# Preset reference images

Use a separate Python environment with requirements.txt. Keep the source files and
bundles outside public directories and Git. Each bundle represents one camera and
one calibration epoch. Choose stationary, correctly composed photos of the empty
room. A preset without an approved image retains its text control.

Example manifest

```json
{
  "host": "192.168.1.10",
  "references": [
    {
      "id": "pulpit",
      "number": 18,
      "pose": { "pan": -1060, "tilt": -70, "zoom": 13696 },
      "path": "pulpit.jpg"
    }
  ]
}
```

Run from tools/visual with a private output directory. Building refuses to
overwrite an existing bundle. The full reference is preserved for offline analysis.
Set STEEPLE_PRESET_REFERENCES_FILE to the private bundle path and restart the app.
Only thumbnails for the selected camera and matching NDI slots are served to operators.

```sh
umask 077
python library.py build /private/manifest.json /private/library.json
python library.py benchmark /private/library.json /private/camera-framing.json /private/observations.jsonl
python -m unittest
```

Each observation line contains id, pose and path as above. Use the same pixel
dimensions and reported pose. A null measurement means insufficient agreement.
Positive pan units indicate a correction toward the right. The experimental
PanBias filter estimates shared pan error from independent registrations.
Pass the previously applied pan correction when replaying a corrected move.
The filter has no hardware interface. Its thresholds and uncertainty estimates
need validation on more lighting conditions and views before enabling motion.

For chronological replay add a numeric hour field to every observation and pass
`--variance-per-hour` in squared pan units per hour. The resulting correction is
a candidate for the next command, never a request to move the current shot.

## Passive measurements

Enable `STEEPLE_PASSIVE_CALIBRATION=1` with PTZ tracing, framing calibration,
and a reference library. The Nix package includes the Python worker, OpenCV and
FFmpeg. The worker reads the local MediaMTX WebRTC RTSP feed only when the
camera and the selected NDI preview match. It samples after two seconds of
stable preset observations, again after a change to a different reference
preset, and about once a minute during a hold. Movement invalidates pending work.

The application stores 90 days of numeric diagnostics in
`visual-calibration.sqlite` in its data directory. Query recent results with

```sql
SELECT datetime(time/1000, 'unixepoch'), preset, status, details
FROM observations ORDER BY time DESC LIMIT 30;
```

The epoch identifies the reference library and optics together. A new epoch
starts a fresh estimate. The initial process variance of one squared pan unit
per hour and the four-standard-deviation innovation gate are experimental.
Inspect raw corrections and outliers alongside the estimate. A persistent
step can remain outside the gate. The estimate never drives camera commands.
