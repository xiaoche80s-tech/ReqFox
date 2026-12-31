// An attached browser may receive a Playwright upload as an in-memory Blob.
// Pick the actual fixture path to exercise Chromium's disk-backed upload path.
export async function chooseFile(page, file) {
  const session = await page.context().newCDPSession(page)
  try {
    const { root } = await session.send('DOM.getDocument')
    const { nodeId } = await session.send('DOM.querySelector', {
      nodeId: root.nodeId,
      selector: 'input[type=file]',
    })
    await session.send('DOM.setFileInputFiles', { nodeId, files: [file] })
  } finally {
    await session.detach()
  }
}
