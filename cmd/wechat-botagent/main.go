package main

import (
	"bufio"
	"context"
	"errors"
	"flag"
	"fmt"
	"io"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"strings"
	"syscall"
	"time"

	"github.com/skip2/go-qrcode"

	"wechat-botagent/internal/agent"
	"wechat-botagent/internal/bot"
	"wechat-botagent/internal/ilink"
	"wechat-botagent/internal/local"
)

const usage = `用法：wechat-botagent <命令> [选项]
  init [--workspace PATH] [--model PROVIDER/MODEL] [--pi PATH]  微信扫码登录
  check-config                                                检查本地配置
  run                                                         前台收发私聊
配置：~/.wechat-botagent/config.json
`

func main() {
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	if err := execute(ctx, os.Args[1:]); err != nil {
		if errors.Is(err, context.Canceled) {
			return
		}
		fmt.Fprintln(os.Stderr, "wechat-botagent:", err)
		os.Exit(1)
	}
}

func execute(ctx context.Context, args []string) error {
	if len(args) == 0 || args[0] == "help" || args[0] == "--help" || args[0] == "-h" {
		fmt.Print(usage)
		return nil
	}
	home, err := os.UserHomeDir()
	if err != nil {
		return err
	}
	root := filepath.Join(home, ".wechat-botagent")
	switch args[0] {
	case "init":
		return initConfig(ctx, root, args[1:])
	case "run", "check-config":
		if len(args) > 1 {
			return errors.New("此命令不接受额外参数；请运行 wechat-botagent --help")
		}
		if args[0] == "run" {
			unlock, err := local.Lock(root)
			if err != nil {
				return err
			}
			defer unlock()
		}
		var cfg local.Config
		if err := local.Load(local.ConfigPath(root), &cfg); err != nil {
			if errors.Is(err, os.ErrNotExist) {
				return errors.New("尚未配置微信账号，请先运行 init")
			}
			return err
		}
		if err := cfg.Validate(); err != nil {
			return err
		}
		pi, err := exec.LookPath(cfg.PiCommand)
		if err != nil {
			return errors.New("找不到 Pi CLI，请安装 Pi 或配置 pi_command")
		}
		if args[0] == "check-config" {
			fmt.Println("本地配置检查通过（未连接微信或模型）。")
			return nil
		}
		return run(ctx, root, cfg, pi)
	default:
		return errors.New("未知命令；请运行 wechat-botagent --help")
	}
}

func initConfig(ctx context.Context, root string, args []string) error {
	flags := flag.NewFlagSet("init", flag.ContinueOnError)
	workspace := flags.String("workspace", "", "Pi 工作区；默认使用 bot 专用目录")
	model := flags.String("model", "", "Pi 模型，留空使用 Pi 默认模型")
	pi := flags.String("pi", "", "Pi 可执行文件；默认从 PATH 查找 pi")
	if err := flags.Parse(args); err != nil {
		if errors.Is(err, flag.ErrHelp) {
			return nil
		}
		return err
	}
	if flags.NArg() != 0 {
		return errors.New("init 不接受位置参数")
	}
	unlock, err := local.Lock(root)
	if err != nil {
		return err
	}
	defer unlock()
	path := local.ConfigPath(root)
	var cfg local.Config
	if err := local.Load(path, &cfg); err != nil && !errors.Is(err, os.ErrNotExist) {
		return err
	}
	flags.Visit(func(f *flag.Flag) {
		switch f.Name {
		case "workspace":
			cfg.Workspace = *workspace
		case "model":
			cfg.Model = *model
		case "pi":
			cfg.PiCommand = *pi
		}
	})
	if cfg.Workspace == "" {
		cfg.Workspace = filepath.Join(root, "workspace")
		if err := local.PrivateDir(cfg.Workspace); err != nil {
			return err
		}
	} else {
		cfg.Workspace, err = filepath.Abs(cfg.Workspace)
		if err != nil {
			return err
		}
	}
	if cfg.PiCommand == "" {
		cfg.PiCommand = "pi"
	}
	// A relative executable path would be interpreted from the configured workspace.
	if strings.ContainsRune(cfg.PiCommand, filepath.Separator) {
		cfg.PiCommand, err = filepath.Abs(cfg.PiCommand)
		if err != nil {
			return err
		}
	}
	if err := cfg.ValidateWorkspace(); err != nil {
		return err
	}
	if _, err := exec.LookPath(cfg.PiCommand); err != nil {
		return errors.New("找不到 Pi CLI，请安装 Pi 或通过 --pi 指定路径")
	}
	ctx, cancel := context.WithTimeout(ctx, 5*time.Minute)
	defer cancel()
	input := bufio.NewReader(os.Stdin)
	cfg.Account, err = ilink.Login(ctx, showQR, func(ctx context.Context) (string, error) {
		return verifyCode(ctx, input)
	})
	if errors.Is(err, context.DeadlineExceeded) {
		return errors.New("登录超时，请重新运行 init")
	}
	if err != nil {
		return err
	}
	if err := local.Save(path, cfg); err != nil {
		return err
	}
	fmt.Printf("微信扫码登录成功，凭据已保存至 %s。\n运行 wechat-botagent run 开始接收私聊。\n", path)
	return nil
}

func showQR(content string) error {
	qr, err := qrcode.New(content, qrcode.Medium)
	if err != nil {
		return errors.New("无法渲染微信登录二维码")
	}
	fmt.Println("请用手机微信扫码并确认授权（请勿分享二维码）：")
	fmt.Print(qr.ToSmallString(false))
	return nil
}

func verifyCode(ctx context.Context, input *bufio.Reader) (string, error) {
	type readResult struct {
		line string
		err  error
	}
	fmt.Print("请输入手机微信显示的验证码：")
	ch := make(chan readResult, 1)
	go func() {
		line, err := input.ReadSlice('\n')
		ch <- readResult{strings.TrimSpace(string(line)), err}
	}()
	select {
	case <-ctx.Done():
		return "", ctx.Err()
	case r := <-ch:
		if r.err != nil && !errors.Is(r.err, io.EOF) {
			return "", errors.New("无法读取验证码")
		}
		return r.line, nil
	}
}

func run(ctx context.Context, root string, cfg local.Config, pi string) error {
	client, err := ilink.New(cfg.Account)
	if err != nil {
		return err
	}
	if err := local.PrivateDir(filepath.Join(root, "accounts")); err != nil {
		return err
	}
	dir := local.AccountDir(root, cfg.Account)
	if err := local.PrivateDir(dir); err != nil {
		return err
	}
	sessions := filepath.Join(dir, "pi-sessions")
	if err := local.PrivateDir(sessions); err != nil {
		return err
	}
	statePath := filepath.Join(dir, "state.json")
	var state bot.State
	if err := local.Load(statePath, &state); err != nil && !errors.Is(err, os.ErrNotExist) {
		return err
	}
	bridge := bot.Bot{
		OwnerID: cfg.Account.OwnerID, Model: cfg.Model, Transport: client,
		Agent: agent.Pi{Command: pi, Model: cfg.Model, Workspace: cfg.Workspace, SessionDir: sessions, ReadTools: cfg.ReadTools},
		Save:  func(s bot.State) error { return local.Save(statePath, s) },
	}
	fmt.Println("开始轮询微信私聊；可在微信发送 /status，按 Ctrl-C 停止。")
	return bridge.Run(ctx, state)
}
