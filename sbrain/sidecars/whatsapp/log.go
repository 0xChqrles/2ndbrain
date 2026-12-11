package main

import (
	"fmt"
	"io"
	"os"
	"strings"
	"sync"
	"time"

	waLog "go.mau.fi/whatsmeow/util/log"
)

// stderrLog is whatsmeow's logger, on stderr (stdout is the handoff). Level from SBRAIN_WHATSAPP_LOG
// (debug | info | warn | error; default warn: whatsmeow's debug lines can carry message metadata).
type stderrLog struct {
	mod   string
	min   int
	out   io.Writer
	mutex *sync.Mutex
}

var levels = map[string]int{"debug": 0, "info": 1, "warn": 2, "error": 3}

func newLog(module string) waLog.Logger {
	lvl, ok := levels[strings.ToLower(os.Getenv("SBRAIN_WHATSAPP_LOG"))]
	if !ok {
		lvl = levels["warn"]
	}
	return &stderrLog{mod: module, min: lvl, out: os.Stderr, mutex: &sync.Mutex{}}
}

func (l *stderrLog) logf(lvl int, name, msg string, args ...any) {
	if lvl < l.min {
		return
	}
	l.mutex.Lock()
	defer l.mutex.Unlock()
	_, _ = fmt.Fprintf(l.out, "%s [%s %s] %s\n", time.Now().UTC().Format("15:04:05.000"), l.mod, name, fmt.Sprintf(msg, args...))
}

func (l *stderrLog) Debugf(msg string, args ...any) { l.logf(0, "DEBUG", msg, args...) }
func (l *stderrLog) Infof(msg string, args ...any)  { l.logf(1, "INFO", msg, args...) }
func (l *stderrLog) Warnf(msg string, args ...any)  { l.logf(2, "WARN", msg, args...) }
func (l *stderrLog) Errorf(msg string, args ...any) { l.logf(3, "ERROR", msg, args...) }
func (l *stderrLog) Sub(mod string) waLog.Logger {
	return &stderrLog{mod: l.mod + "/" + mod, min: l.min, out: l.out, mutex: l.mutex}
}
