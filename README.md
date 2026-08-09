# MapForge ROS

MapForge is a single-page browser application that turns a PDF, PNG, or JPEG
floor plan into a reviewed ROS 2 map pair:

- a binary black-and-white `P5` PGM occupancy image;
- a YAML configuration file for `nav2_map_server`.

All processing happens locally in the browser. Files are not uploaded to a
server. PDF uploads are decoded with PDF.js, respect the PDF page rotation, and
render the selected page at up to 150 DPI. Very large sheets are reduced to a
safe pixel limit before they enter the same grayscale workflow as images. The
displayed DPI is raster quality, not ROS map scale; metres per pixel must still
be calibrated from a known distance.

For multi-page PDFs, previous and next controls select the page to process.
Changing pages resets crop, cleanup, brush, reachability, and calibration state.
PDF support is page rasterization, not semantic wall recognition or OCR; every
rendered page must still be reviewed before it becomes a navigation map.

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
```

Crop values are measured from the source image edges. The YAML origin entered
in the form describes the cropped output map's lower-left corner; cropping does
not automatically preserve an older source-image world frame.

The connectivity overlay is a topology check, not a robot-footprint or costmap
simulation. Before using an exported map on a robot, load the PGM/YAML pair with
the ROS 2 map server and verify its scale, orientation, origin, wall alignment,
and inflated traversability in RViz. Successful file generation proves format
compatibility, not physical map accuracy.
