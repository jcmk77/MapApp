# MapForge ROS

MapForge is a single-page browser application that converts a prepared PNG or
JPEG floor-plan image into a matching ROS 2 map pair:

- a binary grayscale `P5` PGM image;
- a YAML configuration file for `nav2_map_server`.

All processing happens locally in the browser. Images are not uploaded to a
server.

## Requirements covered

The application implements FR-01 through FR-18 from
`PGM Map Generator.pdf`, including supported image upload, source and grayscale
previews, configurable map metadata, validation, matching filenames, valid YAML,
and downloadable PGM/YAML output.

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

Before using an exported map on a robot, load the PGM/YAML pair with the ROS 2
map server and verify its scale, orientation, origin, and wall alignment in
RViz. Successful file generation proves format compatibility, not physical map
accuracy.
