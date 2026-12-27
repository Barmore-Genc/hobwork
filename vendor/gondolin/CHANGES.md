# Hobwork changes to Gondolin

This is `@earendil-works/gondolin` 0.12.0 as published on npm (Apache-2.0, see `LICENSE`), with the changes below. The first commit that adds this directory is the unchanged package, so `git diff <that commit> -- vendor/gondolin` shows every change.

- `package.json`: private, without the build and publish scripts and dev dependencies.
- Streaming request bodies: `httpHooks.streamRequestBody` (`dist/src/http/hooks.*`, `dist/src/internal/http-conversion.*`, `dist/src/qemu/contracts.d.ts`, `dist/src/qemu/http.*`). A request the hook opts in reaches `onRequest` with its body as a stream, with backpressure to the guest and no size limit.
- Streaming answers: a `Response` from `onRequest` is streamed to the guest instead of buffered (`dist/src/qemu/http.js`).
- `VM.exited` (`dist/src/vm/core.*`): resolves when the VM process ends.
- `sandboxfs` (`dist/guest/src/sandboxfs/main.zig`): mounts with FUSE's `allow_other` and reports uid and gid 1000 (Hobwork's guest user) for every file.
- TCP keepalive (`dist/src/qemu/network-stack.js`): the network stack ACKs keepalive probes. Guest connections that stay idle while the host works on an answer, like a merge over the `hobwork` CLI, no longer fail with `read ETIMEDOUT`.
- Host gone (`dist/guest/src/sandboxd/main.zig`): when the control port stays closed for 10s, `sandboxd` resets the VM, which ends QEMU (it runs with `-no-reboot`).
- Stopped VM (`dist/src/qemu/net.js`): closing the network backend fails the answers that wait for the guest to take more, so their bodies are canceled. A body over a `FileHandle` (a `ctx.files` download) otherwise stayed open until garbage collection, which ends the process.
- Port reuse (`dist/src/qemu/network-stack.js`, `net.*`, `http.js`, `ws.js`): a guest connection from a port whose last connection is still on record replaces it. A connection the guest closed first stays on record, and the next one from that port got no reply and failed with `ETIMEDOUT`. What still runs for the old connection no longer touches the new one.
