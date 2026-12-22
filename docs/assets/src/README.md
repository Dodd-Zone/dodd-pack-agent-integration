# Diagram sources

Each `*.html` file here is the source of one PNG one folder up (`<name>-dark.png`).
Dōdd is dark only, so its pictures are too. The files use the dodd.zone Carbon tokens and the
fonts in `fonts/` (SIL Open Font License; the licence texts are beside them), and load
nothing remote.

To rebuild after an edit, with Node 24 or newer:

```bash
npm install --no-save playwright sharp
npx playwright install chromium
node render.mjs
```

`render.mjs` opens each file headlessly at 2x with `?theme=dark`, screenshots `#frame`
and writes the PNG. Open a file in a browser to preview it.
