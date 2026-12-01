---
name: pdf-forms
description: >-
  Fills and flattens PDF forms. Use when the user asks to fill in a PDF form,
  read its fields, or flatten a filled form before sending it.
---

# PDF forms

Read [the field guide](forms.md) first, then run `scripts/fill.py` with the values as JSON.
For the PDF format itself see [the spec](https://example.com/pdf-spec.html#forms) and [below](#flattening).

```sh
python3 scripts/not-checked-inside-fences.py
```

## Flattening

Run `npm run flatten` or `python3 scripts/fill.py --flatten`.
