# Presets

The design library bundled with Design Studio, copied from
[nexu-io/open-design](https://github.com/nexu-io/open-design) at commit
`de4359c6ee6b4f36f9585b7d6c146e26ccb7f2bf` (Apache-2.0).

- **`design-templates/`** - copied in full: `SKILL.md`, `references/`, `assets/`,
  examples and scripts. Per-folder `LICENSE` files are preserved; some templates
  are vendored from other projects and keep their original license and
  attribution.
- **`design-systems/`** - only `DESIGN.md` and `tokens.css` from each package.
  Each one is a design reference inspired by that brand; it is not affiliated
  with or endorsed by the company.

Design Studio reads this folder by default. In the panel settings you can point
it at a full Open Design checkout instead, which also unlocks the functional
skills and any newer templates.

## Refreshing from a checkout

```sh
rsync -a --exclude 'AGENTS.md' <checkout>/design-templates/ presets/design-templates/
find <checkout>/design-systems -mindepth 2 -maxdepth 2 -type f \
  \( -name DESIGN.md -o -name tokens.css \) -exec sh -c '
    for f; do d="presets/design-systems/$(basename "$(dirname "$f")")";
      mkdir -p "$d"; cp -p "$f" "$d/"; done' sh {} +
```
