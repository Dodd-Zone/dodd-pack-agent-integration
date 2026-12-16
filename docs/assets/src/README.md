# Diagram sources

Each `*.html` file here is the source of the PNGs one folder up
(`<name>-dark.png` and `<name>-light.png`). They use the dodd.zone Carbon tokens and the
fonts in `fonts/` (SIL Open Font License; the licence texts are beside them), and load
nothing remote.

To rebuild after an edit, with Node 24 or newer:

```bash
npm install --no-save playwright sharp
npx playwright install chromium
node render.mjs
```

`render.mjs` opens each file headlessly at 2x with `?theme=dark` and `?theme=light`,
screenshots `#frame` and writes the PNGs. Open a file in a browser to preview it;
add `?theme=light` for the light version.
