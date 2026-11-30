package agent

import (
	"context"
	"os"
	"path/filepath"
	"testing"
)

func TestPiStdinAndFinalReply(t *testing.T) {
	dir := t.TempDir()
	command := filepath.Join(dir, "fake-pi")
	script := `#!/bin/sh
set -eu
case " $* " in *" --no-tools "*) ;; *) exit 1;; esac
case " $* " in *" --session-id test-session "*) ;; *) exit 2;; esac
case " $* " in *" @do-not-read "*) exit 3;; esac
IFS= read -r prompt || :
[ "$prompt" = @do-not-read ] || exit 4
printf '%s\n' '{"type":"message_end","message":{"role":"assistant","content":[{"type":"text","text":"intermediate"}]}}'
printf '%s\n' '{"type":"message_end","message":{"role":"assistant","stopReason":"stop","content":[{"type":"thinking","text":"hidden"},{"type":"text","text":"final reply"}]}}'
`
	if err := os.WriteFile(command, []byte(script), 0o700); err != nil {
		t.Fatal(err)
	}
	p := Pi{Command: command, Workspace: dir, SessionDir: dir}
	text, err := p.Run(context.Background(), "test-session", "@do-not-read")
	if err != nil || text != "final reply" {
		t.Fatalf("Run: %q, %v", text, err)
	}
}
