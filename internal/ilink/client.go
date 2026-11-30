package ilink

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"
)

const DefaultURL = "https://ilinkai.weixin.qq.com"

var ErrSessionExpired = errors.New("微信登录已失效，请重新运行 init")

type Account struct {
	Token   string `json:"token"`
	BotID   string `json:"bot_id"`
	OwnerID string `json:"owner_id"`
	BaseURL string `json:"base_url"`
}

func (a Account) Validate() error {
	if a.Token == "" || strings.ContainsAny(a.Token, "\r\n") || a.BotID == "" || a.OwnerID == "" || a.BotID == a.OwnerID {
		return errors.New("微信凭据或扫码账号 ID 缺失或无效")
	}
	return validateURL(a.BaseURL)
}

// Keep tokens and verification codes on the WeChat API domain, not arbitrary redirects.
func validateURL(raw string) error {
	u, err := url.Parse(raw)
	if err != nil || u.Scheme != "https" || u.User != nil || u.Port() != "" || u.RawQuery != "" || u.ForceQuery || u.Fragment != "" || (u.Path != "" && u.Path != "/") {
		return errors.New("无效的微信 API 地址")
	}
	host := strings.ToLower(u.Hostname())
	if host != "weixin.qq.com" && !strings.HasSuffix(host, ".weixin.qq.com") {
		return errors.New("微信 API 地址不在 weixin.qq.com 域内")
	}
	return nil
}

type Client struct {
	base, token string
	http        *http.Client
}

func newClient(base, token string) *Client {
	return &Client{base: strings.TrimRight(base, "/"), token: token, http: &http.Client{
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
	}}
}

func New(a Account) (*Client, error) {
	if err := a.Validate(); err != nil {
		return nil, err
	}
	return newClient(a.BaseURL, a.Token), nil
}

type result struct {
	Ret     int `json:"ret"`
	ErrCode int `json:"errcode"`
}

func (r result) err() error {
	if r.Ret == -14 || r.ErrCode == -14 {
		return ErrSessionExpired
	}
	if r.Ret != 0 || r.ErrCode != 0 {
		return fmt.Errorf("微信 API 返回 ret=%d errcode=%d", r.Ret, r.ErrCode)
	}
	return nil
}

type baseInfo struct {
	ChannelVersion string `json:"channel_version"`
	BotAgent       string `json:"bot_agent"`
}

var protocolInfo = baseInfo{"2.4.10", "wechat-botagent/0.1.0"}

func (c *Client) call(ctx context.Context, timeout time.Duration, method, endpoint string, query url.Values, body, out any) error {
	ctx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	u := c.base + "/ilink/bot/" + endpoint
	if len(query) > 0 {
		u += "?" + query.Encode()
	}
	var payload io.Reader
	if body != nil {
		data, err := json.Marshal(body)
		if err != nil {
			return fmt.Errorf("%s: 请求编码失败", endpoint)
		}
		payload = bytes.NewReader(data)
	}
	req, err := http.NewRequestWithContext(ctx, method, u, payload)
	if err != nil {
		return fmt.Errorf("%s: 无法构造请求", endpoint)
	}
	req.Header.Set("iLink-App-Id", "bot")
	req.Header.Set("iLink-App-ClientVersion", strconv.Itoa(2<<16|4<<8|10))
	if method == http.MethodPost {
		var id [4]byte
		_, _ = rand.Read(id[:])
		decimal := strconv.FormatUint(uint64(binary.BigEndian.Uint32(id[:])), 10)
		req.Header.Set("X-WECHAT-UIN", base64.StdEncoding.EncodeToString([]byte(decimal)))
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("AuthorizationType", "ilink_bot_token")
		if c.token != "" {
			req.Header.Set("Authorization", "Bearer "+c.token)
		}
	}
	resp, err := c.http.Do(req)
	if err != nil {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		// Raw HTTP errors can include the URL, which may contain a login secret.
		return fmt.Errorf("%s: 微信网络请求失败", endpoint)
	}
	defer resp.Body.Close()
	if c.token != "" && (resp.StatusCode == http.StatusUnauthorized || resp.StatusCode == http.StatusForbidden) {
		return ErrSessionExpired
	}
	if resp.StatusCode != http.StatusOK {
		return fmt.Errorf("%s: 微信 HTTP %d", endpoint, resp.StatusCode)
	}
	const maxResponse = 8 << 20
	data, err := io.ReadAll(io.LimitReader(resp.Body, maxResponse+1))
	if ctx.Err() != nil {
		return ctx.Err()
	}
	if err != nil || len(data) > maxResponse || json.Unmarshal(data, out) != nil {
		return fmt.Errorf("%s: 微信响应无效", endpoint)
	}
	return nil
}

const (
	UserMessage = 1
	botMessage  = 2
	textItem    = 1
	finished    = 2
)

type Item struct {
	Type int `json:"type"`
	Text struct {
		Body string `json:"text"`
	} `json:"text_item"`
}

type Message struct {
	ID      json.RawMessage `json:"message_id,omitempty"`
	Client  string          `json:"client_id"`
	From    string          `json:"from_user_id"`
	To      string          `json:"to_user_id"`
	Group   string          `json:"group_id,omitempty"`
	Type    int             `json:"message_type"`
	State   int             `json:"message_state"`
	Context string          `json:"context_token"`
	Items   []Item          `json:"item_list"`
}

func (m Message) Text() string {
	var pieces []string
	for _, item := range m.Items {
		if item.Type == textItem && strings.TrimSpace(item.Text.Body) != "" {
			pieces = append(pieces, item.Text.Body)
		}
	}
	return strings.TrimSpace(strings.Join(pieces, "\n"))
}

func (m Message) Key() string {
	var id string
	if json.Unmarshal(m.ID, &id) != nil {
		// The API also represents uint64 message IDs as unquoted JSON numbers.
		id = string(m.ID)
	}
	if _, err := strconv.ParseUint(id, 10, 64); err == nil && id != "0" {
		return "message:" + id
	}
	if m.Client != "" {
		return "client:" + m.Client
	}
	return ""
}

type Updates struct {
	result
	Cursor   *string   `json:"get_updates_buf"`
	Messages []Message `json:"msgs"`
	Timeout  int       `json:"longpolling_timeout_ms"`
}

func (c *Client) Poll(ctx context.Context, cursor string, timeout time.Duration) (Updates, error) {
	var updates Updates
	body := struct {
		Cursor string   `json:"get_updates_buf"`
		Info   baseInfo `json:"base_info"`
	}{cursor, protocolInfo}
	if err := c.call(ctx, timeout, http.MethodPost, "getupdates", nil, body, &updates); err != nil {
		return Updates{}, err
	}
	return updates, updates.err()
}

func (c *Client) Reply(ctx context.Context, inbound Message, text string) error {
	if inbound.From == "" || inbound.Context == "" || inbound.Group != "" || text == "" {
		return errors.New("缺少私聊回复所需字段")
	}
	item := Item{Type: textItem}
	item.Text.Body = text
	body := struct {
		Message Message  `json:"msg"`
		Info    baseInfo `json:"base_info"`
	}{Message{To: inbound.From, Context: inbound.Context, Type: botMessage, State: finished, Client: "wechat-botagent-" + rand.Text(), Items: []Item{item}}, protocolInfo}
	var ret result
	if err := c.call(ctx, 15*time.Second, http.MethodPost, "sendmessage", nil, body, &ret); err != nil {
		return err
	}
	return ret.err()
}
