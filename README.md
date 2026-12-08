# 🧹 FTL Formatter (Workaround)

Fixes multiline attribute indentation in FreeMarker (`<@macro>`, `<#directive>`) and HTML tags in `.ftl` files, a gap IntelliJ’s formatter doesn’t cover. It is **not** a full FTL formatter.

> [!NOTE]
> **🤖 AI disclaimer:** This tool, including its code, tests and README, was created with the help of AI.

## 🚀 Usage

```bash
node ftl-format.js file.ftl                # print to stdout
node ftl-format.js file.ftl --write        # write in place
node ftl-format.js file.ftl --write --max-width=100 --indent=4   # default: 120 / 2
node ftl-format.js --stdin < input.ftl > output.ftl
find src -name '*.ftl' -exec node ftl-format.js {} --write \;
```

> [!WARNING]
> Before running `--write` on a whole tree: commit first, check the diff on real templates, and set `--max-width` to your editor width. Complex FTL forms aren’t fully covered.

## 📐 Wrapping rules

| Case | Result |
| --- | --- |
| Single parameter (incl. `x = a + b`) | one line, any length (stacked hash/array stays stacked) |
| `<#if>` / `<#elseif>` | always one line |
| `<#import>` | always one line |
| One line in source and fits | stays one line |
| Stacked by hand (2+ attributes) | stays stacked, indentation fixed |
| Too wide | one attribute per line, `>` / `/>` aligned with the tag |
| Hash `{...}` / array `[...]` | same rules, recursively |

```ftl
<!-- --max-width=40 -->
<@button text="Click me" variant="filled" size="base" />

<!-- becomes -->
<@button
  text="Click me"
  variant="filled"
  size="base"
/>
```

## ✨ Other fixes

**Assignments** (`=`, `+=`, `-=`, `*=`, `/=`, `%=`) stay together. Comparisons and `=` inside brackets are never respaced.

```ftl
<#local base = "wib-button wib-button--" + variant />
```

**Glued tags** move to their own line: anything after a `<#...>` directive, and directives after an opening tag. `<#else>`, `<#elseif>` and `<#recover>` align with their opener. This adds a newline to the rendered output.

```ftl
<!-- before -->
<div><#nested></div>

<!-- after -->
<div>
  <#nested>
</div>
```

**Glued macro calls** (`class="x"<@attributes._attrs attr/>`) become their own attribute.

**Closing tags** stay glued only if the whole element fits on one line. Text after a wrapped opener gets its own line. Short text-only HTML content collapses:

```ftl
<div>
  content
</div>
<!-- becomes -->
<div>content</div>
```

**Imports:** consecutive `<#import>` lines are sorted, local paths before `node_modules`, each by alias. Blank lines and comments end a block.

**Self-closing tags** get a space before `/>`.

## 🔒 Left untouched

- Text, `${...}` and comments
- Bodies of `<script>`, `<style>`, `<pre>`, `<textarea>`
- Overall nesting depth
- CRLF line endings
- Quotes inside `${...}` never split an attribute

## 🪤 Known traps

| Trap | Workaround / effect |
| --- | --- |
| Spaced operators in arguments (`a \|\| b`) split when wrapping | use parentheses or a `<#local>` |
| `<#switch>` inside a tag gets mangled | hoist into `<#local>` or `_attrs` hash (inside a quoted value is fine) |
| `<` as comparison outside quotes/brackets | use `lt` |
| `<#include>` wraps, `<#noparse>` bodies get formatted | — |
| Zero-gap `<#sep>` / `<#items>` / `<#case>` / `<#return>` are split | #9 |
| Over-width inline content moves to a new line | adds rendered whitespace (#5) |
| Unterminated `<@macro` swallows following text | #8 |

## 🧪 Tests

```bash
pnpm test:ftl-format   # node --test scripts/stylelint/ftl-format/ftl-format.test.js
```

Covers the golden stress fixture, idempotency (golden and all real templates), CRLF, import sorting and broken input.

The golden is a **characterization snapshot**: it pins current behaviour, including bugs tagged `KNOWN BUG #n`. After an intentional change, regenerate it and review the diff:

```bash
node scripts/stylelint/ftl-format/ftl-format.js \
  scripts/stylelint/ftl-format/__fixtures__/stress.input.ftl --max-width=120 \
  > scripts/stylelint/ftl-format/__fixtures__/stress.expected.ftl
```

- Fixtures sit outside the hook and lint-staged globs, so editing them never triggers the formatter.
- Keep section 16 (string ending in `\\`) last, so a quote-parity regression can’t poison other sections.

## 🔌 Integration

Hook and lint-staged run `--write --max-width=120` on `themes/wibank-theme/src` and `bricks/*/src`, never `lib/**`.

| Where | Config | Runs |
| --- | --- | --- |
| Claude Code PostToolUse hook | `.claude/posttooluse.ps1` | on each edit, before class-vocabulary lint (non-zero exit is info only) |
| lint-staged | `.lintstagedrc.cjs` | pre-commit, once per file |
| IntelliJ File Watcher | `.idea/watcherTasks.xml` (local) | on save (`Settings → Tools → File Watchers`) |

<details>
<summary><b>IntelliJ External Tool (per machine)</b></summary>

`Settings → Tools → External Tools → +`

| Field | Value |
| --- | --- |
| Name | `FTL Format` |
| Group | `Format` |
| Program | `node` |
| Arguments | `ftl-format.js $FilePath$ --write` |
| Working directory | `$ProjectFileDir$/scripts/stylelint/ftl-format` |

Shortcut: `Settings → Keymap → External Tools → Format → FTL Format` (e.g. `Ctrl+Alt+Shift+Z`).

</details>