package main

import (
	"math/rand/v2"
	"time"
)

// Backoff paces reconnections (D-369: no reconnect storms). whatsmeow's own auto-reconnect is off: it retries a
// connection that drops right after connecting with no delay, so a flapping link would reconnect in a loop. Here the
// wait doubles from Min to Max while connections keep dropping, and goes back to Min only after a connection stayed up
// for Stable.
type Backoff struct {
	Min, Max, Stable time.Duration
	cur              time.Duration
}

// Next is the wait before the next attempt, given how long the last connection stayed up (0: it never came up).
func (b *Backoff) Next(uptime time.Duration) time.Duration {
	switch {
	case b.cur == 0 || uptime >= b.Stable:
		b.cur = b.Min
	default:
		b.cur = min(b.cur*2, b.Max)
	}
	return b.cur
}

// jitter adds up to a fifth of d, so a restarted fleet of one never lines up with WhatsApp's own retry windows.
func jitter(d time.Duration) time.Duration {
	if d <= 0 {
		return 0
	}
	return d + time.Duration(rand.Int64N(int64(d)/5+1))
}
