# Third-party notices

The application code in this repository is MIT-licensed (see [`LICENSE`](LICENSE)).
The following bundled components keep their own licences.

## FFmpeg and ffprobe

`ffmpeg-static` ships an FFmpeg build, and `ffprobe-static` ships ffprobe, both under
**GPL-3.0-or-later**. They are separate programs invoked by Palmier Pro at runtime, not
linked into its MIT-licensed source. The full licence text and build information travel
with the binaries:

- `node_modules/ffmpeg-static/ffmpeg.exe.LICENSE`
- `node_modules/ffmpeg-static/ffmpeg.exe.README`
- `node_modules/ffprobe-static/LICENSE`

Source for those builds is available from the respective upstream projects:

- FFmpeg — <https://ffmpeg.org/download.html>
- `ffmpeg-static` — <https://github.com/eugeneware/ffmpeg-static>
- `ffprobe-static` — <https://github.com/joshwnj/ffprobe-static>

## Other dependencies

npm dependencies retain the licences declared in their own `package.json` files. The
production dependency tree is what ships in the installer; run `npm ls --omit=dev` to
list it.
