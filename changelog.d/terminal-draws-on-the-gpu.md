### Changed
- The terminal draws on the GPU (WebGL2) on a desktop computer with a real graphics chip, so many panes
  of output stay smooth at lower CPU. Phones, tablets and software GPUs keep drawing with the page's
  own text, and so does a tab whose GPU keeps failing. Switch back in Settings > Terminal > Terminal
  drawing.
