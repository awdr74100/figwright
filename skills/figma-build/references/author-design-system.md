# Authoring design-system assets

Loaded when the file genuinely lacks a token / style / component the source UI needs (grounding via
`get_variable_defs` / `scan_components` / `get_styles` came back empty for it). **Authoring is the
exception, not the default** — instance and bind what exists first; only build a new primitive when
the system has no equivalent, and name it to fit the system's conventions
(`color/primary`, `spacing/4`, `Heading/H1`).

## Variables (tokens)

Build the collection top-down — the collection hands you the mode id you need to set values.

1. **`create_variable_collection`** (`name`) → returns `{ collectionId, defaultModeId,
   hiddenFromPublishing }`. Figma auto-creates one mode; **keep `defaultModeId`** —
   `set_variable_value` needs a `modeId`. A collection created here starts **hidden from
   publishing** (one made in the Figma UI does not), so its tokens are left out when the file is
   published as a library: pass `hiddenFromPublishing: false` for a design system meant to be
   shared, or flip it later with `update_variable_collection`.
2. **`create_variable`** (`name`, `collectionId`, `resolvedType`: `COLOR` / `FLOAT` / `STRING` /
   `BOOLEAN`, optional `scopes` / `description` / `hiddenFromPublishing`). Group with slashes in the
   name (`color/primary`, `space/md`) — that's the folder structure the picker and
   `get_variable_defs` show back. Give `scopes` when the token is for one kind of field (a radius
   token `["CORNER_RADIUS"]`, a gap `["GAP"]`), and `[]` for a **primitive** that semantic tokens
   alias, which keeps it out of the pickers. A `description` says what the token is for.
3. **`set_variable_value`** (`variableId`, `modeId`, `value`) per mode. `value` shape follows the
   type: a number for `FLOAT`, a string for `STRING`, a boolean for `BOOLEAN`, `{ r, g, b, a }`
   (0–1) for `COLOR` — add `space: "SRGB"` when the colour comes from code (see the colour-space
   rule in [`write-rules.md`](./write-rules.md)) — or `{ type: "VARIABLE_ALIAS", id }` to alias
   another variable (semantic token → primitive token).
4. **`set_variable_code_syntax`** (`variableId`, `codeSyntax: { WEB: "--color-primary" }`) — when
   the variable comes **from an existing code token** (a CSS custom property, a Tailwind theme key),
   declare that source name here. It closes the round-trip: future codegen reads it back as the
   authoritative name (`codeSyntax` on the resolved token) instead of re-deriving one from the
   Figma name. Skip it for tokens that have no code-side counterpart yet.

Then **bind** the new variable the same way you'd bind an existing one — colour via
`bind_variable_to_paint`, scalars via `bind_variable_to_node` (see `write-rules.md`).

The whole chain fits in **one `batch`**, each op naming what an earlier one created as `"$N"`: a
bare `"$0"` reads the id its argument asks for (`collectionId` → the collection, `modeId` → the mode
`add_variable_mode` made, or a new collection's default mode), `"$N.key"` names any result key.

```json
{
  "ops": [
    { "tool": "create_variable_collection", "params": { "name": "Color" } },
    { "tool": "add_variable_mode", "params": { "collectionId": "$0", "name": "Dark" } },
    {
      "tool": "create_variable",
      "params": { "name": "color/primary", "collectionId": "$0", "resolvedType": "COLOR" }
    },
    {
      "tool": "set_variable_value",
      "params": {
        "variableId": "$2",
        "modeId": "$0.defaultModeId",
        "value": { "r": 0.2, "g": 0.4, "b": 1, "a": 1, "space": "SRGB" }
      }
    },
    {
      "tool": "set_variable_value",
      "params": {
        "variableId": "$2",
        "modeId": "$1",
        "value": { "r": 0.5, "g": 0.7, "b": 1, "a": 1, "space": "SRGB" }
      }
    }
  ]
}
```

**Known limits (grounded, expected — not bugs):**

- **Editing a variable later**: `update_variable` (`variableId` + any of `name`, `description`,
  `scopes`, `hiddenFromPublishing`) changes it in place — id, values and bindings stay. Each type
  takes only some scopes (a COLOR takes the fill / stroke / effect colour ones, a STRING text content
  and font names, a BOOLEAN only `ALL_SCOPES`, EASING / TIMING none); a refusal names the ones it
  takes. A variable from a library is read-only here.
- **Modes are plan-gated.** `add_variable_mode` (e.g. a `Dark` mode) fails with
  `Limited to 1 modes only` on free/Starter files — the tool is faithfully surfacing Figma's plan
  limit. Don't stop at the error: fall back to a **paired collection** — create a second collection
  named for the theme (e.g. `Color/Dark`) holding the **same variable names** with that theme's
  values, and tell the user why (the same-name pairing is what `figma-codegen` recognises as a
  theme axis when reading the file back). Native multi-mode theming needs a paid plan.

**Cleanup:** delete a single variable with `delete_variable`, or a whole collection (and every
variable in it) with `delete_variable_collection` — remove an authoring mistake rather than leaving
an orphan collection behind.

## Styles (shared paint / text / effect / grid)

- **`create_paint_style`** (`name`, `paints`) — SOLID or gradient, same paint shape as `set_fills`.
  Slashes in the name group it (`Brand/Primary`).
- **`create_text_style`** (`name`, `fontName`, `fontSize`, `lineHeight`, `letterSpacing`) — the font
  is loaded before assignment; `lineHeight.unit` is `AUTO` / `PIXELS` / `PERCENT` (AUTO omits the
  value). `fontName` is `{ family, style?, variationSettings? }`: on a variable family a whole weight
  ramp can be one `family` + `{ wght: … }` per style, and `style` may be omitted to let Figma resolve
  the closest named instance. `get_fonts` reports which axes a family accepts under `variationAxes`.
- Effect / grid styles have their own create tools.
- **Editing an existing style** (the design system already has it, and code changed its value): use
  `update_paint_style` / `update_text_style` / `update_effect_style` / `update_grid_style`
  (`styleId` + only the fields that changed; omitted fields stay as-is) — **don't** `create_*` a
  second style with the same name, which leaves a duplicate, and don't delete and recreate one: a new
  style is a new id, and every node that used the old one loses it. Re-syncing a style ramp from code
  is the common case; `get_styles` gives you the `styleId`s to target.
- **Documenting a style**: every style `create_*` / `update_*` takes `description` (plain text — a
  style has no rich-text description) and `documentationLinks` (at most one `{ uri }`, scheme
  included; `[]` removes it). `get_styles` returns the links only with `documentation: true`.
- **A value the style binds to a variable is a reference, not a literal.** `get_styles` reports those
  bindings as `boundVariables` (`{ field: variableId }`) on the paint / effect / layout grid that
  owns them — and on the text style itself for typography — with `variables` naming each id. Paints
  and effects **replace wholesale**, so an `update_*` that omits `boundVariables` replaces the
  reference with a frozen copy and the style silently stops tracking its token. Carry the binding
  through: send the paint/effect back **with** its `boundVariables`. And when what actually changed
  is the token's value, change the **variable** (`set_variable_value`) rather than the style.

Apply a style to a node with `apply_style_to_node` (`field`: fill / stroke / effect / grid / text).
Prefer a **variable** for a single colour/scalar token and a **style** for a reusable multi-property
look (a shadow, a type ramp step). The two compose rather than compete: a style's own values can be
**bound to variables**, which is how a shadow tracks a colour token or a grid tracks a spacing one.
Bind by including `boundVariables` (`{ field: variableId }`) on the paint / effect / layout grid you
pass to `create_*` / `update_*` / `set_fills` / `set_strokes` / `set_effects` / `set_layout_grids` —
`color` on a SOLID paint or a gradient stop, `color` / `radius` / `spread` / `offsetX` / `offsetY`
on a shadow, `sectionSize` / `count` / `offset` / `gutterSize` on a grid. A binding whose variable
id does not resolve is an error, not a silent miss, so a stale id fails loudly instead of painting
the value white.

A **text style** binds the same way, on `create_text_style` / `update_text_style` — `fontSize`,
`lineHeight`, `letterSpacing`, `paragraphSpacing` and `paragraphIndent` to a FLOAT variable,
`fontFamily` / `fontStyle` to a STRING one — which is how a type ramp step tracks the size and
weight tokens instead of restating them. Two differences from the paints and effects above, both
because a text style write is a **patch** rather than a whole-array replacement: omitting a field
leaves it as it was (it does not unbind), so pass `null` to unbind one; and a bound field wins over
a literal passed for that same field in the same call, so send one or the other, not both.

## Components & variant sets

1. **`create_component`** — a reusable main component (size/name/position). Build its internals like
   any frame (auto-layout, children, bound tokens — see `assemble-screens.md`). To promote something
   you already built or imported — a laid-out frame, or the vectors from an `import_svg` logo/icon —
   pass **`fromNodeId`** to convert that node into a component in place (keeps its parent/position
   unless `parentId` is given), then `create_instance` it to reuse it. That's the SVG-to-reusable-icon
   path: `import_svg` → `create_component fromNodeId` → `create_instance`. A `batch` refuses
   `fromNodeId`: convert outside it and use the returned `nodeId`, or build a new component inside it by
   creating it empty and naming it as `"$N"`.
2. **Name each variant member with `Prop=Value` syntax _before_ combining** — `Size=Small`,
   `Size=Large`. The set derives its variant properties from these names.
3. **`combine_as_variants`** (`nodeIds`: ≥2 COMPONENTs, optional `name`) → a `COMPONENT_SET`. Read it
   back (`get_node`) to confirm the property was derived (each child keeps its `Prop=Value` name under
   the set).

**Non-variant properties** (a real DS component usually needs these too — an optional icon, editable
label text, a swappable nested icon) are authored separately from variants, and each is a **declare +
bind** pair:

1. **`add_component_property`** (`componentId`, `name`, `type`, `defaultValue`) → declares a `BOOLEAN`
   (show/hide), `TEXT` (editable string), or `INSTANCE_SWAP` (swappable instance) property. Returns a
   `propertyId` (`Show Icon#4:2`). The property is **inert on its own** — declaring is only half.
2. **`bind_component_property`** (`nodeId`, `field`, `propertyId`) attaches it to the sublayer it
   drives: `visible` for a BOOLEAN, `characters` for a TEXT node, `mainComponent` for an INSTANCE.
   Bind the same property to several layers by calling once per layer (one BOOLEAN hiding a whole
   group). **A declared-but-unbound property controls nothing** — always bind, then `get_component_api`
   to confirm the property and its default read back.
3. **`edit_component_property`** renames / re-defaults (returns a new `propertyId` on rename);
   **`delete_component_property`** removes it. VARIANT properties stay the domain of `combine_as_variants`.

Declare and bind in **one `batch`**: `bind_component_property`'s `propertyId` can be `"$N"` — the
property an earlier `add_component_property` declared — and so can a `set_instance_properties` key.
An INSTANCE_SWAP value or `defaultValue` takes the component's **node id** (`"$N"` for one made in
the batch — a component, never an instance). A library component's id is the `mainComponent` id of an
instance of it in this file (`get_node`); its key is refused. A TEXT value stays text even when it
reads `"$5"`.

Once authored, switch back to the reuse path: `create_instance` the new component, bind the new
tokens, and assemble (see `assemble-screens.md`).
