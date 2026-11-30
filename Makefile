GO ?= go
LDFLAGS ?= -checklinkname=0

.PHONY: build test check
build:
	$(GO) build -ldflags='$(LDFLAGS)' -o bin/wechat-botagent ./cmd/wechat-botagent

test:
	$(GO) test -race -ldflags='$(LDFLAGS)' ./...

check: build test
	$(GO) vet ./...
	@test -z "$$(gofmt -l cmd internal)" || { gofmt -l cmd internal; exit 1; }
