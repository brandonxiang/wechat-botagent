package local

import (
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"syscall"

	"wechat-botagent/internal/ilink"
)

type Config struct {
	Account   ilink.Account `json:"account"`
	Workspace string        `json:"workspace"`
	PiCommand string        `json:"pi_command"`
	Model     string        `json:"model,omitempty"`
	ReadTools bool          `json:"read_tools"`
}

func (c Config) Validate() error {
	if err := c.Account.Validate(); err != nil {
		return err
	}
	return c.ValidateWorkspace()
}

func (c Config) ValidateWorkspace() error {
	if !filepath.IsAbs(c.Workspace) {
		return errors.New("workspace 必须为绝对路径")
	}
	if info, err := os.Stat(c.Workspace); err != nil || !info.IsDir() {
		return errors.New("workspace 不是可用目录")
	}
	if c.PiCommand == "" {
		return errors.New("pi_command 不能为空")
	}
	return nil
}

func ConfigPath(root string) string { return filepath.Join(root, "config.json") }

func AccountDir(root string, a ilink.Account) string {
	hash := sha256.Sum256([]byte(a.BotID + "\x00" + a.OwnerID))
	return filepath.Join(root, "accounts", fmt.Sprintf("%x", hash[:]))
}

func PrivateDir(path string) error {
	if err := os.MkdirAll(path, 0o700); err != nil {
		return err
	}
	info, err := os.Lstat(path)
	if err != nil {
		return err
	}
	if !info.IsDir() || info.Mode().Perm()&0o077 != 0 {
		return fmt.Errorf("需要非符号链接的私有目录：%s", path)
	}
	return nil
}

// Lock serializes init and run for one local configuration (macOS/Linux).
func Lock(root string) (func(), error) {
	if err := PrivateDir(root); err != nil {
		return nil, err
	}
	f, err := os.OpenFile(filepath.Join(root, "bot.lock"), os.O_CREATE|os.O_RDWR|syscall.O_NOFOLLOW, 0o600)
	if err != nil {
		return nil, err
	}
	if err := syscall.Flock(int(f.Fd()), syscall.LOCK_EX|syscall.LOCK_NB); err != nil {
		_ = f.Close()
		if errors.Is(err, syscall.EWOULDBLOCK) {
			return nil, errors.New("已有 wechat-botagent init/run 在使用此配置目录")
		}
		return nil, err
	}
	return func() { _ = f.Close() }, nil
}

func Load(path string, out any) error {
	info, err := os.Lstat(path)
	if err != nil {
		return err
	}
	if !info.Mode().IsRegular() || info.Mode().Perm()&0o077 != 0 || info.Size() > 16<<20 {
		return fmt.Errorf("不是可用的私有文件：%s", path)
	}
	data, err := os.ReadFile(path)
	if err != nil {
		return err
	}
	if err := json.Unmarshal(data, out); err != nil {
		return fmt.Errorf("JSON 无效：%s", path)
	}
	return nil
}

// Save atomically replaces a private JSON file; its parent must already exist.
func Save(path string, value any) error {
	f, err := os.CreateTemp(filepath.Dir(path), ".state-*")
	if err != nil {
		return err
	}
	defer os.Remove(f.Name())
	enc := json.NewEncoder(f)
	enc.SetIndent("", "  ")
	if err := enc.Encode(value); err != nil {
		_ = f.Close()
		return err
	}
	if err := f.Sync(); err != nil {
		_ = f.Close()
		return err
	}
	if err := f.Close(); err != nil {
		return err
	}
	return os.Rename(f.Name(), path)
}
