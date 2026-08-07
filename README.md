# MapForge ROS

MapForge is a single-page browser application that turns a PNG or JPEG floor
plan into a reviewed ROS 2 map pair:

- a binary black-and-white `P5` PGM occupancy image;
- a YAML configuration file for `nav2_map_server`.

All processing happens locally in the browser. Images are not uploaded to a
server.

The hybrid cleanup workflow keeps the source image immutable and lets the user:

- crop away borders, title blocks, and unused drawing space;
- review conservative removal suggestions for light annotations, long thin
  drafting lines, and small isolated marks;
- erase false obstacles or draw missing walls with reversible manual tools;
- check which white cells are connected to a selected starting point;
- calibrate metres per pixel from two points with a known distance.

Suggestions are never exported until the user applies them. Automatic cleanup
is intentionally conservative because a flattened raster can make walls,
dimensions, door arcs, and grid lines look identical.

## Requirements covered

The application implements FR-01 through FR-18 from `PGM Map Generator.pdf`,
including supported image upload, source and occupancy previews, configurable
map metadata, validation, matching filenames, valid YAML, and downloadable
PGM/YAML output. The cleanup editor extends those requirements without changing
the PGM/YAML format.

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
