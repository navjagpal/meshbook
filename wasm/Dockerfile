# Reproducible Go -> WebAssembly build image for MeshBook.
FROM golang:1.27-bookworm

WORKDIR /src/wasm
COPY go.mod go.sum* ./
RUN go mod download

COPY . .
RUN GOOS=js GOARCH=wasm go build -trimpath -ldflags="-s -w" -o /out/tailscale.wasm ./cmd/meshbook-wasm \
    && cp "$(go env GOROOT)/lib/wasm/wasm_exec.js" /out/wasm_exec.js 2>/dev/null \
       || cp "$(go env GOROOT)/misc/wasm/wasm_exec.js" /out/wasm_exec.js
