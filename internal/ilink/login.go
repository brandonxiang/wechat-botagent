package ilink

import (
	"context"
	"errors"
	"net/http"
	"net/url"
	"strings"
	"time"
)

// Login displays a QR code and returns only after the phone authorizes a connection.
func Login(ctx context.Context, display func(string) error, verify func(context.Context) (string, error)) (Account, error) {
	return login(ctx, newClient(DefaultURL, ""), display, verify)
}

func login(ctx context.Context, client *Client, display func(string) error, verify func(context.Context) (string, error)) (Account, error) {
	var qr struct {
		result
		ID      string `json:"qrcode"`
		Content string `json:"qrcode_img_content"`
	}
	if err := client.call(ctx, 15*time.Second, http.MethodPost, "get_bot_qrcode", url.Values{"bot_type": {"3"}}, struct {
		LocalTokens []string `json:"local_token_list"`
	}{[]string{}}, &qr); err != nil {
		return Account{}, err
	}
	if err := qr.err(); err != nil {
		return Account{}, err
	}
	if qr.ID == "" || qr.Content == "" {
		return Account{}, errors.New("微信未返回登录二维码")
	}
	if err := display(qr.Content); err != nil {
		return Account{}, err
	}
	var code string
	for {
		var status struct {
			result
			Status       string `json:"status"`
			BotToken     string `json:"bot_token"`
			BotID        string `json:"ilink_bot_id"`
			UserID       string `json:"ilink_user_id"`
			BaseURL      string `json:"baseurl"`
			RedirectHost string `json:"redirect_host"`
		}
		query := url.Values{"qrcode": {qr.ID}}
		if code != "" {
			query.Set("verify_code", code)
		}
		err := client.call(ctx, 35*time.Second, http.MethodGet, "get_qrcode_status", query, nil, &status)
		if ctx.Err() != nil {
			return Account{}, ctx.Err()
		}
		if err != nil && !errors.Is(err, context.DeadlineExceeded) {
			return Account{}, err
		}
		if err == nil {
			if err := status.err(); err != nil {
				return Account{}, err
			}
			code = ""
			switch status.Status {
			case "wait", "scaned":
			case "scaned_but_redirect":
				base := "https://" + status.RedirectHost
				if err := validateURL(base); err != nil {
					return Account{}, err
				}
				client.base = strings.TrimRight(base, "/")
			case "need_verifycode":
				code, err = verify(ctx)
				if err != nil {
					return Account{}, err
				}
				if len(code) == 0 || len(code) > 16 || strings.ContainsFunc(code, func(r rune) bool { return r < '0' || r > '9' }) {
					return Account{}, errors.New("微信验证码必须是数字，请重新运行 init")
				}
				continue
			case "confirmed":
				if status.BaseURL == "" {
					status.BaseURL = client.base
				}
				a := Account{Token: status.BotToken, BotID: status.BotID, OwnerID: status.UserID, BaseURL: status.BaseURL}
				return a, a.Validate()
			case "expired":
				return Account{}, errors.New("微信二维码已过期，请重新运行 init")
			case "verify_code_blocked":
				return Account{}, errors.New("微信已暂停验证码校验，请稍后重试")
			case "binded_redirect":
				return Account{}, errors.New("微信未签发新凭据（该 Bot 已绑定）；请使用原有配置，或在微信中解除旧绑定后重试")
			default:
				return Account{}, errors.New("微信返回了未知的登录状态")
			}
		}
		select {
		case <-ctx.Done():
			return Account{}, ctx.Err()
		case <-time.After(time.Second):
		}
	}
}
