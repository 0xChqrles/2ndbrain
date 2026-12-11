package main

// The handoff to sbrain (D-369): JSON lines on stdout, acknowledgements on stdin.
//
//   stdout  one JSON object per line: `state`, `me`, `phone`, `history`, `msg` lines, and `flush` lines that end a
//           batch of `msg` lines: {"t":"flush","seq":N}. Nothing else is ever written to stdout (logs go to stderr).
//   stdin   one line {"ack":N} per flush, written by sbrain once every record of the batch is committed to
//           raw_inbound (deduplicated on chat JID + message id, so a batch delivered twice is stored once).
//
// A batch is delivered when its ack comes back. Until then the event handler does not return, and with
// SynchronousAck whatsmeow does not acknowledge the message to WhatsApp's server: a batch lost to a crash or a halt
// is delivered again by the server at the next connection (the decrypted-event buffer replays the plaintext).
// stdin closing (sbrain gone) fails every pending and future delivery.

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"io"
	"sync"
)

// ErrClosed: sbrain closed stdin; nothing can be delivered any more.
var ErrClosed = errors.New("sbrain closed the handoff")

// Wire is the stdout/stdin handoff. Safe for concurrent use.
type Wire struct {
	mu     sync.Mutex
	out    *bufio.Writer
	seq    uint64
	ackMu  sync.Mutex
	acked  uint64
	ackCh  chan struct{} // closed and replaced on every ack
	closed chan struct{}
}

// NewWire writes to out and reads acks from in until in ends.
func NewWire(out io.Writer, in io.Reader) *Wire {
	w := &Wire{out: bufio.NewWriterSize(out, 1<<16), ackCh: make(chan struct{}), closed: make(chan struct{})}
	go w.readAcks(in)
	return w
}

func (w *Wire) readAcks(in io.Reader) {
	defer close(w.closed)
	sc := bufio.NewScanner(in)
	sc.Buffer(make([]byte, 4096), 1<<20)
	for sc.Scan() {
		var a struct {
			Ack *uint64 `json:"ack"`
		}
		if json.Unmarshal(sc.Bytes(), &a) != nil || a.Ack == nil {
			continue // not an ack: ignored
		}
		w.ackMu.Lock()
		if *a.Ack > w.acked {
			w.acked = *a.Ack
			close(w.ackCh)
			w.ackCh = make(chan struct{})
		}
		w.ackMu.Unlock()
	}
}

// Closed is closed when sbrain closes stdin.
func (w *Wire) Closed() <-chan struct{} { return w.closed }

// Send writes one line that needs no ack (state, me, phone, history progress).
func (w *Wire) Send(v any) error {
	w.mu.Lock()
	defer w.mu.Unlock()
	return w.writeLocked(v)
}

func (w *Wire) writeLocked(v any) error {
	b, err := json.Marshal(v)
	if err != nil {
		return err
	}
	if _, err = w.out.Write(append(b, '\n')); err != nil {
		return err
	}
	return w.out.Flush()
}

type flushLine struct {
	T   string `json:"t"`
	Seq uint64 `json:"seq"`
}

// Deliver writes the records and a flush line, then waits for sbrain's ack of that flush. An empty batch is
// delivered at once.
func (w *Wire) Deliver(ctx context.Context, records []*Record) error {
	if len(records) == 0 {
		return nil
	}
	w.mu.Lock()
	for _, r := range records {
		if err := w.writeLocked(r); err != nil {
			w.mu.Unlock()
			return err
		}
	}
	w.seq++
	seq := w.seq
	err := w.writeLocked(flushLine{T: "flush", Seq: seq})
	w.mu.Unlock()
	if err != nil {
		return err
	}
	for {
		w.ackMu.Lock()
		done, ch := w.acked >= seq, w.ackCh
		w.ackMu.Unlock()
		if done {
			return nil
		}
		select {
		case <-ch:
		case <-w.closed:
			// An ack read just before stdin closed still counts.
			w.ackMu.Lock()
			done = w.acked >= seq
			w.ackMu.Unlock()
			if done {
				return nil
			}
			return ErrClosed
		case <-ctx.Done():
			return ctx.Err()
		}
	}
}
