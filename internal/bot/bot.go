package bot

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"errors"
	"fmt"
	"log"
	"strings"
	"time"

	"wechat-botagent/internal/ilink"
)

type Transport interface {
	Poll(context.Context, string, time.Duration) (ilink.Updates, error)
	Reply(context.Context, ilink.Message, string) error
}

type Runner interface {
	Run(ctx context.Context, session, prompt string) (string, error)
}

type State struct {
	Cursor  string   `json:"cursor"`
	Session string   `json:"session"`
	Recent  []string `json:"recent"`
}

func NewSession() string {
	var id [16]byte
	_, _ = rand.Read(id[:])
	id[6] = id[6]&0x0f | 0x40
	id[8] = id[8]&0x3f | 0x80
	return fmt.Sprintf("%x-%x-%x-%x-%x", id[:4], id[4:6], id[6:8], id[8:10], id[10:])
}

type Bot struct {
	OwnerID   string
	Model     string
	Transport Transport
	Agent     Runner
	Save      func(State) error
}

func (b Bot) Run(ctx context.Context, state State) error {
	if state.Session == "" {
		state.Session = NewSession()
		if err := b.Save(state); err != nil {
			return err
		}
	}
	timeout, backoff := 35*time.Second, time.Second
	for ctx.Err() == nil {
		started := time.Now()
		updates, err := b.Transport.Poll(ctx, state.Cursor, timeout)
		if ctx.Err() != nil {
			return nil
		}
		if errors.Is(err, ilink.ErrSessionExpired) {
			return err
		}
		if err != nil && !errors.Is(err, context.DeadlineExceeded) {
			log.Printf("微信收件失败，%s 后继续：%v", backoff, err)
			if !sleep(ctx, backoff) {
				return nil
			}
			backoff = min(2*backoff, 30*time.Second)
			continue
		}
		backoff = time.Second
		if updates.Timeout > 0 {
			timeout = time.Duration(min(max(updates.Timeout, 1000), 65000)+5000) * time.Millisecond
		}
		if err == nil {
			if err := b.handle(ctx, &state, updates); err != nil {
				return err
			}
		}
		if len(updates.Messages) == 0 && time.Since(started) < 500*time.Millisecond && !sleep(ctx, 500*time.Millisecond) {
			return nil
		}
	}
	return nil
}

func (b Bot) handle(ctx context.Context, state *State, updates ilink.Updates) error {
	for _, m := range updates.Messages {
		if ctx.Err() != nil {
			return nil
		}
		if b.OwnerID == "" || m.From != b.OwnerID || m.Group != "" || m.Type != ilink.UserMessage || m.Context == "" {
			continue
		}
		text := m.Text()
		if text == "" {
			continue
		}
		key := m.Key()
		if key != "" {
			key = fmt.Sprintf("%x", sha256.Sum256([]byte(key)))
			seen := false
			for _, recent := range state.Recent {
				seen = seen || key == recent
			}
			if seen {
				continue
			}
		}
		priorSession := state.Session
		answer := b.answer(ctx, state, text)
		if ctx.Err() != nil {
			return nil
		}
		for _, part := range splitText(answer, 1500) {
			if err := b.Transport.Reply(ctx, m, part); err != nil {
				if errors.Is(err, ilink.ErrSessionExpired) {
					return err
				}
				if ctx.Err() != nil {
					return nil
				}
				log.Printf("微信回复失败，跳过剩余分段以避免重复发送：%v", err)
				break
			}
		}
		if key != "" {
			state.Recent = append(state.Recent, key)
			if len(state.Recent) > 256 {
				state.Recent = state.Recent[len(state.Recent)-256:]
			}
		}
		if key != "" || priorSession != state.Session {
			if err := b.Save(*state); err != nil {
				return err
			}
		}
	}
	if ctx.Err() == nil && updates.Cursor != nil && state.Cursor != *updates.Cursor {
		state.Cursor = *updates.Cursor
		return b.Save(*state)
	}
	return nil
}

func (b Bot) answer(ctx context.Context, state *State, text string) string {
	switch text {
	case "/help":
		return "/status 查看状态\n/new 开始新会话\n/help 查看命令\n其他文本交给本机 Pi。"
	case "/status":
		model := b.Model
		if model == "" {
			model = "Pi 默认模型"
		}
		return "微信已连接\nAgent：Pi\n模型：" + model
	case "/new":
		state.Session = NewSession()
		return "已切换到新的 Pi 会话。"
	}
	if len(text) > 32<<10 {
		return "消息太长，请分段发送。"
	}
	answer, err := b.Agent.Run(ctx, state.Session, text)
	if err != nil {
		if ctx.Err() == nil {
			log.Printf("Pi 执行失败：%v", err)
		}
		return "Pi 暂时无法回复，请在本机检查模型和运行日志。"
	}
	return answer
}

func splitText(text string, limit int) []string {
	const maxParts = 12
	runes := []rune(text)
	var parts []string
	for len(runes) > limit {
		if len(parts) == maxParts-1 {
			suffix := "\n…（回复已截断）"
			return append(parts, string(runes[:limit-len([]rune(suffix))])+suffix)
		}
		n := limit
		candidate := string(runes[:limit])
		if lastBreak := strings.LastIndexByte(candidate, '\n'); lastBreak >= len(candidate)/2 {
			n = len([]rune(candidate[:lastBreak+1]))
		}
		parts = append(parts, string(runes[:n]))
		runes = runes[n:]
	}
	if len(runes) > 0 {
		parts = append(parts, string(runes))
	}
	return parts
}

func sleep(ctx context.Context, delay time.Duration) bool {
	select {
	case <-ctx.Done():
		return false
	case <-time.After(delay):
		return true
	}
}
