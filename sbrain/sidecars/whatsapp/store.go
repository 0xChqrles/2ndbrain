package main

// whatsmeow's device store (D-369): a SQLite file (pure Go, no cgo) next to the Telegram session, mode 0600, never
// backed up (a restored copy of a Signal session store is older than the server's view of it: re-linking is the
// recovery). One process at a time: an exclusive lock on `<store>.lock`, so `sbrain whatsapp login` and the
// connector never connect with the same keys at once (two connections with one identity replace each other).

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"net/url"
	"os"
	"path/filepath"
	"sync"
	"syscall"

	"go.mau.fi/whatsmeow/store"
	"go.mau.fi/whatsmeow/store/sqlstore"
	"go.mau.fi/whatsmeow/types"
	waLog "go.mau.fi/whatsmeow/util/log"
	_ "modernc.org/sqlite"
)

// ErrBusy: another sidecar holds the store.
var ErrBusy = errors.New("the WhatsApp store is in use by another sbrain-whatsapp process")

// Store is the opened device store with its lock.
type Store struct {
	Container *sqlstore.Container
	lock      *os.File
}

// OpenStore opens (creating it if needed) the store at path and takes its lock.
func OpenStore(ctx context.Context, path string, log waLog.Logger) (*Store, error) {
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		return nil, err
	}
	lock, err := os.OpenFile(path+".lock", os.O_CREATE|os.O_RDWR, 0o600)
	if err != nil {
		return nil, err
	}
	if err := syscall.Flock(int(lock.Fd()), syscall.LOCK_EX|syscall.LOCK_NB); err != nil {
		_ = lock.Close()
		if errors.Is(err, syscall.EWOULDBLOCK) {
			return nil, ErrBusy
		}
		return nil, err
	}
	if f, err := os.OpenFile(path, os.O_CREATE|os.O_RDWR, 0o600); err == nil {
		_ = f.Close()
	}
	_ = os.Chmod(path, 0o600)
	q := url.Values{}
	q.Add("_pragma", "foreign_keys(1)")
	q.Add("_pragma", "busy_timeout(10000)")
	q.Add("_pragma", "journal_mode(WAL)")
	// BEGIN IMMEDIATE: a deferred transaction that reads, then writes, cannot wait out another writer (SQLite answers
	// SQLITE_BUSY at once, whatever busy_timeout says); seen live as "database is locked" while decrypting the phone's
	// first messages after the link, each a lost message until the phone retries.
	q.Add("_txlock", "immediate")
	db, err := sql.Open("sqlite", "file:"+path+"?"+q.Encode())
	if err != nil {
		_ = lock.Close()
		return nil, err
	}
	c := sqlstore.NewWithDB(db, "sqlite3", log)
	if err := c.Upgrade(ctx); err != nil {
		_ = db.Close()
		_ = lock.Close()
		return nil, fmt.Errorf("store upgrade: %w", err)
	}
	return &Store{Container: c, lock: lock}, nil
}

// Close closes the database and releases the lock.
func (s *Store) Close() {
	_ = s.Container.Close()
	_ = s.lock.Close()
}

// storeResolver answers Resolver from the device store, and keeps group names in memory (from the joined-groups
// query at connect, group change events and the history sync).
type storeResolver struct {
	dev    *store.Device
	mu     sync.Mutex
	groups map[types.JID]string
}

func newStoreResolver(dev *store.Device) *storeResolver {
	return &storeResolver{dev: dev, groups: map[types.JID]string{}}
}

func (s *storeResolver) PN(ctx context.Context, jid types.JID) types.JID {
	if jid.Server != types.HiddenUserServer {
		return jid
	}
	pn, err := s.dev.LIDs.GetPNForLID(ctx, jid.ToNonAD())
	if err != nil || pn.IsEmpty() {
		return jid
	}
	return pn
}

func (s *storeResolver) contact(ctx context.Context, jid types.JID) types.ContactInfo {
	c, err := s.dev.Contacts.GetContact(ctx, jid.ToNonAD())
	if err != nil {
		return types.ContactInfo{}
	}
	return c
}

func (s *storeResolver) Name(ctx context.Context, jid types.JID) string {
	c := s.contact(ctx, jid)
	return firstNonEmpty(c.FullName, c.FirstName, c.BusinessName)
}

func (s *storeResolver) PushName(ctx context.Context, jid types.JID) string {
	return firstNonEmpty(s.contact(ctx, jid).PushName)
}

func (s *storeResolver) GroupName(jid types.JID) string {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.groups[jid.ToNonAD()]
}

func (s *storeResolver) RememberGroupName(jid types.JID, name string) {
	if name == "" {
		return
	}
	s.mu.Lock()
	s.groups[jid.ToNonAD()] = name
	s.mu.Unlock()
}
