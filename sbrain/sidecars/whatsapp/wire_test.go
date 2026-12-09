package main

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"io"
	"testing"
	"time"
)

// pipes: the sidecar's stdout (read by the test as sbrain) and stdin (written by the test).
func pipes(t *testing.T) (*Wire, *bufio.Scanner, *io.PipeWriter) {
	t.Helper()
	outR, outW := io.Pipe()
	inR, inW := io.Pipe()
	t.Cleanup(func() { _ = outW.Close(); _ = inW.Close() })
	return NewWire(outW, inR), bufio.NewScanner(outR), inW
}

func TestDeliverWaitsForTheAck(t *testing.T) {
	w, out, in := pipes(t)
	recs := []*Record{{T: "msg", V: 1, ID: "A"}, {T: "msg", V: 1, ID: "B"}}
	done := make(chan error, 1)
	go func() { done <- w.Deliver(context.Background(), recs) }()
	var lines []map[string]any
	for len(lines) < 3 && out.Scan() {
		var m map[string]any
		if err := json.Unmarshal(out.Bytes(), &m); err != nil {
			t.Fatalf("not JSON: %s", out.Bytes())
		}
		lines = append(lines, m)
	}
	if lines[0]["id"] != "A" || lines[1]["id"] != "B" || lines[2]["t"] != "flush" || lines[2]["seq"] != float64(1) {
		t.Fatalf("lines: %v", lines)
	}
	select {
	case <-done:
		t.Fatal("delivered before the ack")
	case <-time.After(50 * time.Millisecond):
	}
	_, _ = in.Write([]byte("not json\n{\"other\":1}\n{\"ack\":1}\n"))
	if err := <-done; err != nil {
		t.Fatal(err)
	}
	// The next batch needs the next ack; an old one does not count.
	go func() { done <- w.Deliver(context.Background(), recs[:1]) }()
	for i := 0; i < 2 && out.Scan(); i++ {
	}
	_, _ = in.Write([]byte("{\"ack\":1}\n"))
	select {
	case <-done:
		t.Fatal("an old ack delivered a new batch")
	case <-time.After(50 * time.Millisecond):
	}
	_, _ = in.Write([]byte("{\"ack\":2}\n"))
	if err := <-done; err != nil {
		t.Fatal(err)
	}
}

func TestDeliverFailsWhenSbrainCloses(t *testing.T) {
	w, out, in := pipes(t)
	go func() {
		for out.Scan() {
		}
	}()
	done := make(chan error, 1)
	go func() { done <- w.Deliver(context.Background(), []*Record{{T: "msg", ID: "A"}}) }()
	time.Sleep(20 * time.Millisecond)
	_ = in.Close()
	if err := <-done; !errors.Is(err, ErrClosed) {
		t.Fatalf("want ErrClosed, got %v", err)
	}
	<-w.Closed()
}

func TestDeliverHonoursTheContext(t *testing.T) {
	w, out, _ := pipes(t)
	go func() {
		for out.Scan() {
		}
	}()
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Millisecond)
	defer cancel()
	if err := w.Deliver(ctx, []*Record{{T: "msg", ID: "A"}}); !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("want deadline, got %v", err)
	}
	if err := w.Deliver(context.Background(), nil); err != nil {
		t.Fatalf("an empty batch is delivered at once: %v", err)
	}
}

func TestBackoff(t *testing.T) {
	b := Backoff{Min: 5 * time.Second, Max: 40 * time.Second, Stable: time.Minute}
	got := []time.Duration{b.Next(0), b.Next(time.Second), b.Next(time.Second), b.Next(time.Second), b.Next(time.Second),
		b.Next(2 * time.Minute), b.Next(0)}
	want := []time.Duration{5, 10, 20, 40, 40, 5, 10}
	for i := range want {
		if got[i] != want[i]*time.Second {
			t.Fatalf("step %d: got %v want %v (all %v)", i, got[i], want[i]*time.Second, got)
		}
	}
	for i := 0; i < 100; i++ {
		if j := jitter(10 * time.Second); j < 10*time.Second || j > 12*time.Second {
			t.Fatalf("jitter out of range: %v", j)
		}
	}
}
