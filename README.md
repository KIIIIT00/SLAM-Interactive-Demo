# SLAM Interactive Demo

Interactive point-cloud maps and trajectories of monocular thermal SLAM methods on the MS2 evaluation sequences.

**Live demo: <https://kiiiit00.github.io/SLAM-Interactive-Demo/>**

- **One view**: all ticked trajectories with the ground truth over one method's map (thermal-image gray).
- **Compare two maps**: two methods' maps left and right of a draggable divider.
- **Side by side**: one panel per method; all panels share one camera.
- **Alignment**: Sim(3) or SE(3), fitted on the whole trajectory or on its start only.

The page is static (three.js r170 from jsDelivr). To view it locally:

```bash
python3 -m http.server 8000
# then open http://localhost:8000
```

`data/manifest.json` lists the sequences and methods; `data/<sequence>/<method>.<alignment>.bin` hold the maps,
trajectories and camera frustums, already in the ground-truth frame.

Thermal images and ground truth: MS2 dataset (U. Shin et al., "Deep Depth Estimation From Thermal Image," CVPR 2023).
