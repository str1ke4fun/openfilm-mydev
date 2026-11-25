---
'@openfilm/desktop': patch
---

Keep every declared model capability when a DSH provider is applied from OpenFilm: the ACP overlay now carries each
model's `input` modalities (text and image), context window and token limit instead of reducing the model to its id.
