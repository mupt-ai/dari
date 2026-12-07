# Contributing

Open a pull request with a clear description of the change and any relevant
context for reviewers. Keep it focused and include tests when behavior changes.

## Local Development

```bash
go vet ./... && go test -race ./... && go build ./cmd/dari
bun install --frozen-lockfile
(cd packages/router && bun run build && bun run typecheck && bun test)
(cd packages/gateway && bun run typecheck && bun test)
```

The local inference engine lives in
[mupt-ai/dari-inference](https://github.com/mupt-ai/dari-inference).

## Sign Your Commits

Every commit must be signed off (`git commit -s`), certifying the
[Developer Certificate of Origin](https://developercertificate.org/). CI checks
it; `git rebase --signoff main` fixes a branch that missed it.

## How Changes Land

This repository is published from Dari's private monorepo, so pull requests are
not merged here. A maintainer reviews yours on GitHub. Once it is approved,
they apply your commits to the monorepo and close the pull request. The change
reaches `main` here once it merges there, credited to you.

## License

Contributions are licensed under [Apache-2.0](LICENSE).
