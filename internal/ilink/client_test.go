package ilink

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"sync/atomic"
	"testing"
	"time"
)

func TestPollAndReply(t *testing.T) {
	var sent atomic.Bool
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost || r.Header.Get("Authorization") != "Bearer secret" || r.Header.Get("iLink-App-Id") != "bot" || r.Header.Get("AuthorizationType") != "ilink_bot_token" {
			t.Error("missing request method or iLink headers")
		}
		switch r.URL.Path {
		case "/ilink/bot/getupdates":
			var body struct {
				Cursor string   `json:"get_updates_buf"`
				Info   baseInfo `json:"base_info"`
			}
			if json.NewDecoder(r.Body).Decode(&body) != nil || body.Cursor != "old" || body.Info.BotAgent == "" {
				t.Error("incorrect poll body")
			}
			fmt.Fprint(w, `{"ret":0,"get_updates_buf":"next","msgs":[{"message_id":18446744073709551615,"from_user_id":"owner","message_type":1,"context_token":"context","item_list":[{"type":1,"text_item":{"text":"你好"}}]}]}`)
		case "/ilink/bot/sendmessage":
			var body struct {
				Msg Message `json:"msg"`
			}
			if json.NewDecoder(r.Body).Decode(&body) != nil || body.Msg.To != "owner" || body.Msg.Context != "context" || body.Msg.Text() != "收到" || body.Msg.Client == "" || body.Msg.Type != 2 || body.Msg.State != 2 {
				t.Error("incorrect reply body")
			}
			sent.Store(true)
			fmt.Fprint(w, `{"ret":0}`)
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()
	c := newClient(srv.URL, "secret")
	u, err := c.Poll(context.Background(), "old", time.Second)
	if err != nil || u.Cursor == nil || *u.Cursor != "next" || len(u.Messages) != 1 {
		t.Fatalf("Poll: %+v, %v", u, err)
	}
	if m := u.Messages[0]; m.Key() != "message:18446744073709551615" || m.Text() != "你好" {
		t.Fatalf("incorrect inbound message: %+v", m)
	}
	if err := c.Reply(context.Background(), u.Messages[0], "收到"); err != nil || !sent.Load() {
		t.Fatalf("Reply: %v; sent=%v", err, sent.Load())
	}
}

func TestLoginWithVerification(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/ilink/bot/get_bot_qrcode":
			if r.Method != http.MethodPost || r.URL.Query().Get("bot_type") != "3" {
				t.Error("incorrect QR request")
			}
			fmt.Fprint(w, `{"qrcode":"key","qrcode_img_content":"scan-me"}`)
		case "/ilink/bot/get_qrcode_status":
			if r.Method != http.MethodGet || r.URL.Query().Get("qrcode") != "key" {
				t.Error("incorrect QR status request")
			}
			if r.URL.Query().Get("verify_code") != "123456" {
				fmt.Fprint(w, `{"status":"need_verifycode"}`)
				return
			}
			fmt.Fprint(w, `{"status":"confirmed","baseurl":"https://ilinkai.weixin.qq.com","ilink_bot_id":"bot","ilink_user_id":"owner","bot_token":"secret"}`)
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()
	ctx, cancel := context.WithTimeout(context.Background(), time.Second)
	defer cancel()
	a, err := login(ctx, newClient(srv.URL, ""), func(qr string) error {
		if qr != "scan-me" {
			t.Errorf("unexpected QR %q", qr)
		}
		return nil
	}, func(context.Context) (string, error) { return "123456", nil })
	if err != nil || a.OwnerID != "owner" || a.BotID != "bot" || a.Token != "secret" {
		t.Fatalf("login: %+v, %v", a, err)
	}
}

func TestRejectUntrustedURLs(t *testing.T) {
	for _, u := range []string{"http://weixin.qq.com", "https://weixin.qq.com.attacker.tld", "https://evilweixin.qq.com", "https://weixin.qq.com@evil.example", "https://ilinkai.weixin.qq.com/path", "https://ilinkai.weixin.qq.com:8443"} {
		if err := validateURL(u); err == nil {
			t.Errorf("accepted %s", u)
		}
	}
	if err := validateURL(DefaultURL); err != nil {
		t.Fatal(err)
	}
	if !errors.Is((result{ErrCode: -14}).err(), ErrSessionExpired) {
		t.Fatal("expected expired session")
	}
}
