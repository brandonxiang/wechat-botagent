package bot

import (
	"context"
	"strings"
	"testing"
	"time"
	"unicode/utf8"

	"wechat-botagent/internal/ilink"
)

type fakeTransport struct{ replies []string }

func (*fakeTransport) Poll(context.Context, string, time.Duration) (ilink.Updates, error) {
	panic("unexpected poll")
}

func (f *fakeTransport) Reply(_ context.Context, m ilink.Message, text string) error {
	f.replies = append(f.replies, m.From+":"+m.Context+":"+text)
	return nil
}

type fakePi struct{ prompts, sessions []string }

func (f *fakePi) Run(_ context.Context, session, prompt string) (string, error) {
	f.prompts = append(f.prompts, prompt)
	f.sessions = append(f.sessions, session)
	return "reply", nil
}

func TestAuthorizedMessagesAndSession(t *testing.T) {
	transport := &fakeTransport{}
	pi := &fakePi{}
	var saved State
	b := Bot{OwnerID: "owner", Transport: transport, Agent: pi, Save: func(s State) error { saved = s; return nil }}
	state := State{Session: "original"}
	incoming := func(from, group, id, text string) ilink.Message {
		item := ilink.Item{Type: 1}
		item.Text.Body = text
		return ilink.Message{Client: id, From: from, Group: group, Type: ilink.UserMessage, Context: "route", Items: []ilink.Item{item}}
	}
	cursor := "next"
	u := ilink.Updates{Cursor: &cursor, Messages: []ilink.Message{
		incoming("other", "", "x", "reject"),
		incoming("owner", "group", "y", "reject"),
		incoming("owner", "", "a", "prompt one"),
		incoming("owner", "", "a", "duplicate"),
		incoming("owner", "", "b", "/new"),
		incoming("owner", "", "c", "prompt two"),
	}}
	if err := b.handle(context.Background(), &state, u); err != nil {
		t.Fatal(err)
	}
	if len(pi.prompts) != 2 || pi.prompts[0] != "prompt one" || pi.prompts[1] != "prompt two" || pi.sessions[0] != "original" || pi.sessions[1] == "original" {
		t.Fatalf("prompts=%q sessions=%q", pi.prompts, pi.sessions)
	}
	if len(transport.replies) != 3 || transport.replies[0] != "owner:route:reply" || saved.Cursor != cursor || saved.Session != pi.sessions[1] || len(saved.Recent) != 3 {
		t.Fatalf("replies=%q state=%+v", transport.replies, saved)
	}
	if err := b.handle(context.Background(), &saved, u); err != nil || len(transport.replies) != 3 {
		t.Fatalf("replay: %v; replies=%q", err, transport.replies)
	}
}

func TestSplitText(t *testing.T) {
	text := strings.Repeat("中文🙂", 1300)
	parts := splitText(text, 1500)
	if len(parts) != 3 || strings.Join(parts, "") != text {
		t.Fatal("split did not preserve text")
	}
	for _, part := range parts {
		if !utf8.ValidString(part) || utf8.RuneCountInString(part) > 1500 {
			t.Fatal("invalid part")
		}
	}
	parts = splitText(strings.Repeat(text, 5), 1500)
	if len(parts) != 12 || !strings.HasSuffix(parts[11], "（回复已截断）") {
		t.Fatal("expected bounded output")
	}
}
