# MapForge ROS

MapForge ROS keeps automatic preprocessing separate from the safety-critical
ROS export path:

```text
PDF / PNG / JPEG
        |
        v
optional external MapForge CLI
        |
        v
verified .mapforge.zip review bundle
        |
        v
MapApp manual review and cleanup
        |
        v
map.pgm + map.yaml -> ROS 2 Nav2 map_server
```

The external CLI is an optional first stage. It produces a reviewable
suggestion, not a robot-ready map. MapApp remains the authority for applying or
rejecting that suggestion, editing the occupancy raster, confirming scale and
the final trinary preview, and exporting the ROS 2 map pair:

- a trinary `P5` PGM occupancy image (`0` black/occupied, `127`
  gray/unknown, and `255` white/free);
- a YAML configuration file for `nav2_map_server`.

Processing stays on the local machine: the CLI writes a local bundle, and
MapApp reads it in the browser without uploading it to a server. MapApp can
also continue to accept PDF, PNG, or JPEG directly, so the original manual
workflow remains available.

For direct PDF uploads, MapApp decodes with PDF.js, respects the PDF page
rotation, and renders the selected page at the DPI required for a
`0.05 m/pixel` map. Choose the printed title-block scale before confirming it:
`1:250` renders at `127 DPI`, while `1:400` renders at `203.2 DPI`. A required
render over 25 million pixels or 6,500 pixels on either side is rejected with
an explanation; MapForge does not silently lower the DPI and produce a map
with the wrong scale.

For multi-page PDFs, previous and next controls select the page to process.
Changing pages resets crop, cleanup, brush, reachability, and calibration state.
PDF support is page rasterization, not semantic wall recognition or OCR; every
rendered page must still be reviewed before it becomes a navigation map.

PDF resolution is locked to `0.05 m/pixel` because the selected printed scale
determines its render DPI. PNG and JPEG inputs instead use two known points for
resolution calibration. ROS export is deliberately locked to `mode: trinary`,
`negate: 0`, `occupied_thresh: 0.65`, and `free_thresh: 0.25` so gray value
`127` remains unknown in `nav2_map_server`.

The hybrid cleanup workflow keeps the source image immutable and lets the user:

- crop away borders, title blocks, and unused drawing space;
- review conservative removal suggestions for light annotations, long thin
  drafting lines, and small isolated marks;
- erase false obstacles or draw missing walls with brush, line, outline
  rectangle, and filled rectangle tools;
- check which white cells are connected to a selected starting point;
- calibrate metres per pixel from two points with a known distance.

Suggestions are never exported until the user applies them. Automatic cleanup
is intentionally conservative because a flattened raster can make walls,
dimensions, door arcs, and grid lines look identical.

## External preprocessing MVP

The current external backend is `conservative-threshold` version `0.1.0`. It is
a deterministic grayscale baseline, **not** a deep-learning model and **not**
CubiCasa5K. It classifies dark pixels as structure, bright pixels as free paper,
and keeps uncertain midtones occupied in the binary draft. It does not
semantically recognize doors, text, dimensions, furniture, or symbols. The
bundle therefore carries explicit warnings and must be reviewed in MapApp.

The default thresholds are `--dark-gray-max 96`, `--free-gray-min 224`, and
`--closing-radius 0`. A closing radius from `1` through `4` can repair tiny
breaks, but the MVP has no semantic door detections, so morphology may close a
real narrow opening. Zero is the safest default.

### Install the CLI

Python 3.10 or newer is required.

```bash
cd map_pipeline
python3 -m venv .venv
source .venv/bin/activate
python -m pip install -e .
mapforge-pipeline --help
```

The installed `mapforge-pipeline` command and `python -m map_pipeline` expose
the same CLI.

### Create an image review bundle

PNG and JPEG inputs must include a positive `--resolution` in metres per pixel:

```bash
mapforge-pipeline floor-plan.png --resolution 0.05
python -m map_pipeline floor-plan.jpg --resolution 0.025
```

The CLI does not infer image scale. If the value is unknown, calibrate it
before creating the bundle or use MapApp's original direct-image workflow.

### Create a PDF review bundle

PDF inputs require a one-based `--page` and a printed scale denominator of
`250` or `400`:

```bash
mapforge-pipeline floor-plan.pdf --page 1 --scale 250
mapforge-pipeline floor-plan.pdf --page 2 --scale 400
```

PDF output resolution is fixed at `0.05 m/pixel`; do not use `--resolution` to
choose another value. The CLI renders the selected full page at the scale's
required DPI and does not silently downsample it.

By default, output is written beside the source as
`<source-stem>.mapforge.zip`. A custom output must still end in
`.mapforge.zip`:

```bash
mapforge-pipeline floor-plan.png \
  --resolution 0.05 \
  --output review/floor-1.mapforge.zip \
  --origin-x -2.5 --origin-y 1.0 --origin-yaw 0.0
```

Existing output is preserved unless `--force` is supplied.

### Bundle contents

Every `.mapforge.zip` uses schema version 1 and contains only these canonical
paths:

```text
manifest.json
source.png
candidate.png
overlay.png
masks/wall.png
masks/door.png
masks/free.png
masks/obstacle.png
masks/uncertain.png
```

`manifest.json` records source provenance, original-file SHA-256, raster size,
resolution, origin, backend name/version, processing thresholds, warnings, and
the size and SHA-256 of every PNG payload. MapApp validates the archive layout,
metadata, dimensions, binary candidate, sizes, and checksums before accepting
the bundle. `source.png` is the normalized full-page/full-image reference that
MapApp keeps immutable; `candidate.png` is only the proposed occupied/free
editor baseline; `overlay.png` and the five masks explain how the proposal was
produced.

### Review a bundle in MapApp

1. Upload the `.mapforge.zip` using the normal MapApp file picker or drop zone.
2. Compare the immutable source, source overlay, and binary draft. Read every
   warning in the Pipeline draft review card.
3. Choose **Apply Pipeline draft** only if it is a useful starting point, or
   **Revert to raw threshold** to discard it. Either action clears current
   manual edits and undo history while preserving the current crop.
4. Manually inspect and repair walls, doorways, openings, annotations, and
   reachable free space.
5. Confirm the bundle's locked resolution, then prepare and confirm the final
   trinary occupancy preview before downloading PGM/YAML.
6. Load the exported pair with `nav2_map_server` and verify it in RViz before
   using it on a robot.

Importing or previewing a draft never applies it automatically, and the CLI
never bypasses MapApp's scale and final-map confirmation gates.

### Safety limits and model upgrades

The CLI rejects a raster over 6,500 pixels on either side or 25 million total
pixels. MapApp also rejects an empty bundle or ZIP over 256 MB and applies
per-entry and actual streamed expanded-size limits before decoding images.
The CLI preserves the full loaded page/image rather than automatically cropping
or changing map scale. Unknown midtones stay occupied; dark text and drawing
artifacts may also remain occupied. Enabling morphological closing requires
extra attention to doorway widths.

The `SegmentationBackend` contract is intentionally replaceable. A future,
validated CubiCasa5K or similar adapter can emit wall, door, free-space,
obstacle, and uncertainty masks into the same review-bundle format. That model
upgrade should be evaluated on representative project floor plans and checked
for model/code licensing, but it does not need to change MapApp's manual review
or ROS export responsibilities.

## Scale and final-map review

Export has two explicit revision gates:

1. Confirm that the successfully rendered PDF raster matches its `1:250` or
   `1:400` title block, or confirm a raster image against a known distance.
2. Prepare the final occupancy preview. Border-connected white page exterior
   becomes gray/unknown; enclosed white space remains free and black walls stay
   occupied. Confirm the preview only after checking all three classes.

The downloaded PGM uses the exact full-resolution trinary snapshot shown at the
second gate; export never falls back to the raw upload or an unreviewed cleanup
buffer. Changing the source, PDF page or scale, crop, cleanup pixels, threshold,
resolution, origin, or ROS output setting clears the affected confirmations and
removes any previous downloads. View-only pan and zoom do not change the map.

## Cleanup editor controls

Line and rectangle edits appear on a transparent preview layer and change the
map only when the pointer is released. Press `Escape` to cancel a pending
shape. Use `Undo`/`Redo`, `Ctrl/Cmd+Z`, and `Ctrl/Cmd+Shift+Z` (or `Ctrl+Y`) to
move through committed edits.

Use `Pan` or hold `Space` while dragging to move around a large map. `Fit`
frames the complete map, and `Ctrl/Cmd+wheel` zooms around the cursor so the
point being inspected stays in place.

## Requirements covered

The application implements FR-01 through FR-18 from `PGM Map Generator.pdf`,
including supported image upload, source and occupancy previews, configurable
map metadata, validation, matching filenames, valid YAML, and downloadable
PGM/YAML output. The cleanup editor extends those requirements without changing
the PGM/YAML format. PDF upload and page selection are additional capabilities
beyond FR-01.

It also includes the ROS map fields used by the reference `catering_bot`
project: `mode` and the third `origin` value (`yaw`). Defaults match the current
navigation maps:

```yaml
mode: trinary
resolution: 0.05
origin: [0.0, 0.0, 0.0]
negate: 0
occupied_thresh: 0.65
free_thresh: 0.25
```

## Local development

Node.js 22.13 or newer is required.

```bash
npm install
npm run dev
```

Open the local address printed by the development server.

## Validation

```bash
npm run build
npm test
(cd map_pipeline && python -m unittest discover -s tests -v)
```

Crop bounds use source-image coordinates whose origin is at the top left. The
origin entered in the form is the uncropped source map's lower-left pose. On
export, MapForge converts the crop to ROS's lower-left convention: the removed
left pixels and `source height - crop bottom` pixels are multiplied by the map
resolution, rotated by the configured yaw, and added to X/Y. The form values
remain unchanged, so generating twice cannot apply the crop offset twice.

The connectivity overlay is a topology check, not a robot-footprint or costmap
simulation. Before using an exported map on a robot, load the PGM/YAML pair with
the ROS 2 map server and verify its scale, orientation, origin, wall alignment,
and inflated traversability in RViz. Successful file generation proves format
compatibility, not physical map accuracy.
