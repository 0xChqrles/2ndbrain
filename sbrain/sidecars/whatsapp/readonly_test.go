package main

// D-368: read-only for now. No code path may call a whatsmeow method that sends something a contact or WhatsApp's
// presence system sees. Sending is a later, explicit decision (a new D-xx), not a line slipped into this sidecar.

import (
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"testing"
)

var sendCalls = regexp.MustCompile(`\.(SendMessage|SendPresence|SendChatPresence|SubscribePresence|MarkRead|` +
	`SetForceActiveDeliveryReceipts|SendFBMessage|RevokeMessage|BuildEdit|BuildReaction|BuildRevoke|BuildPollVote|` +
	`SendPeerMessage|SetStatusMessage|SetGroupName|SetGroupTopic|JoinGroupWithLink|LeaveGroup|RejectCall|` +
	`SendMediaRetryReceipt|SendAppState|MarkNotDirty|SetPrivacySetting|SetDisappearingTimer|Logout)\(`)

func TestNoSendingCodePath(t *testing.T) {
	files, err := filepath.Glob("*.go")
	if err != nil {
		t.Fatal(err)
	}
	for _, f := range files {
		if strings.HasSuffix(f, "_test.go") {
			continue
		}
		b, err := os.ReadFile(f)
		if err != nil {
			t.Fatal(err)
		}
		for i, line := range strings.Split(string(b), "\n") {
			if m := sendCalls.FindString(line); m != "" && !strings.HasPrefix(strings.TrimSpace(line), "//") {
				t.Errorf("%s:%d calls %s: the sidecar is read-only (D-368)", f, i+1, m)
			}
		}
	}
}
