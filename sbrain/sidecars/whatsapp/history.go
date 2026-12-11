package main

// The history sync (D-369): what the phone uploads to a newly linked companion (the first link asks for the full
// history, RequireFullSync; WhatsApp decides how much comes). Each blob's conversations become `msg` records with
// via "history"; sbrain absorbs the ones from before the source's activation into knowledge/ (D-348), like the other
// sources' history. A message also seen live is the same record (same chat and id), stored once.

import (
	"context"

	"go.mau.fi/whatsmeow/proto/waHistorySync"
	"go.mau.fi/whatsmeow/proto/waWeb"
	"go.mau.fi/whatsmeow/types"
	"go.mau.fi/whatsmeow/types/events"
)

// WebParser is Client.ParseWebMessage.
type WebParser func(chat types.JID, m *waWeb.WebMessageInfo) (*events.Message, error)

// HistoryStats is the `history` line sbrain logs for each blob.
type HistoryStats struct {
	T             string `json:"t"` // "history"
	Type          string `json:"type"`
	Chunk         uint32 `json:"chunk"`
	Progress      uint32 `json:"progress"`
	Conversations int    `json:"conversations"`
	Messages      int    `json:"messages"`
	Skipped       int    `json:"skipped"`
}

// ConvertHistory turns one history blob into records. A group's name from the blob is given to setGroupName first,
// so its messages carry it.
func ConvertHistory(ctx context.Context, hs *waHistorySync.HistorySync, owner Owner, r Resolver, parse WebParser,
	setGroupName func(types.JID, string)) ([]*Record, HistoryStats) {
	st := HistoryStats{T: "history", Type: hs.GetSyncType().String(), Chunk: hs.GetChunkOrder(), Progress: hs.GetProgress()}
	var out []*Record
	for _, conv := range hs.GetConversations() {
		chat, err := types.ParseJID(conv.GetID())
		if err != nil || chatKind(chat) == "" {
			st.Skipped += len(conv.GetMessages())
			continue
		}
		st.Conversations++
		if chat.Server == types.GroupServer {
			if name := firstNonEmpty(conv.GetName(), conv.GetDisplayName()); name != "" {
				setGroupName(chat, name)
			}
		}
		for _, hm := range conv.GetMessages() {
			evt, err := parse(chat, hm.GetMessage())
			if err != nil {
				st.Skipped++
				continue
			}
			rec, ok := Convert(ctx, evt, owner, r, "history")
			if !ok {
				st.Skipped++
				continue
			}
			out = append(out, rec)
		}
	}
	st.Messages = len(out)
	return out, st
}
