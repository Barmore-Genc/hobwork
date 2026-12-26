# Hobwork host docs

These are the host-owned guides for hobs. They live with the Hobwork host release and are mounted read-only into every workspace VM at `/opt/hobwork/docs`, so existing hobs, branches and workspaces always see the current host docs without changing their repository.

Use the offline CLI from the workspace:

```sh
hobwork docs list
hobwork docs list runtime
hobwork docs search "app mode entrypoint"
hobwork docs retrieve runtime
```

Guide ids are file paths under this directory without `.md` (a `README.md` is `index`). Agents can also read the files directly under `/opt/hobwork/docs`.

This directory currently holds the minimal host docs groundwork. The full guide corpus (runtime selection, app vs handler mode, builds, secrets/network, files/data, UI, MCP tools, migrations) is added separately.
