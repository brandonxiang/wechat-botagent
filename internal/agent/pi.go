package agent

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"os/exec"
	"strings"
	"time"
)

const systemPrompt = "你是通过微信私聊提供服务的本机助手。只处理用户明确提出的任务，不主动发送消息、发布、部署、删除重要数据或更改权限。不要披露凭据或其他敏感信息。使用适合微信阅读的简短纯文本回复。"

type Pi struct {
	Command, Model, Workspace, SessionDir string
	ReadTools                             bool
}

func (p Pi) Run(ctx context.Context, session, prompt string) (string, error) {
	ctx, cancel := context.WithTimeout(ctx, 5*time.Minute)
	defer cancel()
	args := []string{"--mode", "json", "-p", "--no-approve", "--no-extensions", "--no-mcp", "--no-skills", "--no-prompt-templates", "--no-context-files",
		"--session-dir", p.SessionDir, "--session-id", session, "--append-system-prompt", systemPrompt}
	if p.ReadTools {
		args = append(args, "--tools", "read,grep,find,ls")
	} else {
		args = append(args, "--no-tools")
	}
	if p.Model != "" {
		args = append(args, "--model", p.Model)
	}
	cmd := exec.CommandContext(ctx, p.Command, args...)
	cmd.Dir = p.Workspace
	// Positional @file inputs would allow a prompt to read files before tools are even enabled.
	cmd.Stdin = strings.NewReader(prompt)
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		return "", errors.New("无法读取 Pi 输出")
	}
	if err := cmd.Start(); err != nil {
		_ = stdout.Close()
		return "", errors.New("无法启动 Pi")
	}
	stop := context.AfterFunc(ctx, func() { _ = stdout.Close() })
	defer stop()
	var text string
	var failed bool
	scanner := bufio.NewScanner(stdout)
	scanner.Buffer(make([]byte, 64<<10), 8<<20)
	for scanner.Scan() {
		var event struct {
			Type    string `json:"type"`
			Message struct {
				Role    string `json:"role"`
				Stop    string `json:"stopReason"`
				Content []struct {
					Type string `json:"type"`
					Text string `json:"text"`
				} `json:"content"`
			} `json:"message"`
		}
		if json.Unmarshal(scanner.Bytes(), &event) != nil || event.Type != "message_end" || event.Message.Role != "assistant" {
			continue
		}
		failed = event.Message.Stop == "error" || event.Message.Stop == "aborted"
		var parts []string
		for _, part := range event.Message.Content {
			if part.Type == "text" {
				parts = append(parts, part.Text)
			}
		}
		text = strings.TrimSpace(strings.Join(parts, "\n"))
	}
	scanErr := scanner.Err()
	if scanErr != nil {
		_ = cmd.Process.Kill()
	}
	waitErr := cmd.Wait()
	if ctx.Err() != nil {
		return "", ctx.Err()
	}
	if scanErr != nil || waitErr != nil || failed || text == "" {
		return "", errors.New("Pi 未返回有效回复，请在本机检查 Pi 和模型配置")
	}
	return text, nil
}
