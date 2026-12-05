# Fork deployment: Sustago cluster

Repository: `sustago/vault-cortex` (fork of `aliasunder/vault-cortex`).

Fork-only. Runs the `remote` image (Obsidian Sync + MCP server) with the vault history at `https://vault-cortex.sustago.de`, namespace `mcp-servers`.

## Layout

| Path | Purpose |
| --- | --- |
| `helm/values_base.yaml` | Chart defaults: one replica, `Recreate`, one RWO volume (`STORAGE_ROOT=/persist`), probes, resources, feature switches |
| `helm/values_prod.yaml` | Domain, vault name, history remote, pinned image tag and digest (written back by CI) |
| `helm/secrets_prod.enc.yaml` | SOPS/age: `mcpAuthToken`, `obsidianAuthToken`, `vaultPassword`, `historyDeployKey` |
| `../.github/workflows/fork-deploy.yml` | Tag `v<upstream>-git.<n>`: tests, image build, deploy, tag write-back |
| `../.github/workflows/fork-helm-sync.yml` | Push to `main` touching `k8s/`: redeploy with the pinned image |

## Secrets

```sh
sops k8s/helm/secrets_prod.enc.yaml
```

- `obsidianAuthToken`: run `npx vault-cortex@latest get-sync-token` locally, then `printf %s "<token>" | sops set --value-stdin k8s/helm/secrets_prod.enc.yaml '["secrets"]["obsidianAuthToken"]'`. The chart refuses to render without it, so the public `/setup` page never starts.
- `vaultPassword`: only for a vault with end-to-end encryption.
- `mcpAuthToken`: 64 hex characters, generated. It is the password on the OAuth consent page and a bearer token that never expires.
- `historyDeployKey`: private half of the deploy key on `tmechsner/obsidian-history` (write access).
- age key: `~/.config/sops/age/vault-cortex-prod.age`, repository secret `SOPS_AGE_KEY_PROD`. CI uses the organization secret `KUBECONFIG_RAW`, which must be enabled for `sustago/vault-cortex`.

## Release

```sh
git tag v1.2.4-git.1 && git push origin v1.2.4-git.1
```

The tag's version part must match `package.json`'s upstream version. CI pushes `ghcr.io/sustago/vault-cortex:1.2.4-git.1`, deploys with `--wait --timeout 20m` (the first boot runs a full Sync and index rebuild before `/healthz` answers) and commits tag and digest to `values_prod.yaml`.

## Checks after a deploy

```sh
kubectl -n mcp-servers logs deploy/vault-cortex | grep -E 'First sync complete|server started|git_history'
curl -s https://vault-cortex.sustago.de/healthz   # {"ok":true,"history":"ok"}
```

## Restore a note from the history

```sh
kubectl -n mcp-servers exec deploy/vault-cortex -- git --git-dir=/persist/data/vault-history.git log --follow --format='%h %aI %an %s' -- "Projects/Plan.md"
kubectl -n mcp-servers exec deploy/vault-cortex -- git --git-dir=/persist/data/vault-history.git show <commit>:"Projects/Plan.md" > Plan.md
```

Copy the file back into the vault on any device; Sync distributes it. The pushed copy in `tmechsner/obsidian-history` has the same history.

## Volume

One PVC holds `vault/`, `config/` (Sync device state) and `data/` (index, OAuth clients, models, logs, `vault-history.git`). Keep them together: the boot refuses a Sync state whose vault is gone, which protects against pushing mass deletions. The PVC carries `helm.sh/resource-policy: keep`.
