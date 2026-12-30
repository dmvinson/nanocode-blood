const paths = {
  chat: 'M8 3h8a6 6 0 0 1 6 6v3a6 6 0 0 1-6 6h-6l-6 4v-6a6 6 0 0 1-2-4V9a6 6 0 0 1 6-6Z',
  grid: 'M3 3h7v7H3zM14 3h7v7h-7zM3 14h7v7H3zM14 14h7v7h-7z',
  settings: 'M10.4 2h3.2l.6 2.4 1.6.7 2.1-1.3 2.3 2.3-1.3 2.1.7 1.6 2.4.6v3.2l-2.4.6-.7 1.6 1.3 2.1-2.3 2.3-2.1-1.3-1.6.7-.6 2.4h-3.2l-.6-2.4-1.6-.7-2.1 1.3-2.3-2.3 1.3-2.1-.7-1.6-2.4-.6v-3.2l2.4-.6.7-1.6-1.3-2.1 2.3-2.3 2.1 1.3 1.6-.7Z M15.5 12a3.5 3.5 0 1 1-7 0 3.5 3.5 0 1 1 7 0Z',
  back: 'M15 5l-7 7 7 7', go: 'M9 5l7 7-7 7', down: 'M6 9l6 6 6-6',
  up: 'M12 20V4M5 11l7-7 7 7', plus: 'M12 4v16M4 12h16', more: 'M5 12h.1M12 12h.1M19 12h.1',
  search: 'M17 10a7 7 0 1 1-14 0 7 7 0 1 1 14 0M15 15l6 6',
  mic: 'M9 6a3 3 0 0 1 6 0v6a3 3 0 0 1-6 0zM5 11a7 7 0 0 0 14 0M12 18v4',
  people: 'M14 20v-2a5 5 0 0 0-5-5H7a5 5 0 0 0-5 5v2M12 7a4 4 0 1 1-8 0 4 4 0 0 1 8 0M16 3a4 4 0 0 1 0 8M22 20v-2a5 5 0 0 0-5-5',
  accounts: 'M16 7a4 4 0 1 1-8 0 4 4 0 1 1 8 0M4 21v-2a6 6 0 0 1 6-6h4a6 6 0 0 1 6 6v2',
  connections: 'M9 14l6-6M10 7l2-2a5 5 0 0 1 7 7l-2 2M14 17l-2 2a5 5 0 0 1-7-7l2-2',
  memory: 'M5 21V5q0-2 2-2h10q2 0 2 2v16l-7-5z',
  approvals: 'M9 3h6v4H9zM9 5H5v16h14V5h-4M8.5 14l2.5 2.5 5-5',
  notifications: 'M4 17h16l-2-4V9a6 6 0 0 0-12 0v4zM10 20q2 3 4 0',
  diagnostics: 'M2 12h5l3-9 4 18 3-9h5', signout: 'M10 4H4v16h6M10 12h11M17 8l4 4-4 4',
  key: 'M15 13a5 5 0 1 0-4-4l-8 8v4h4v-3h3z', refresh: 'M20 10a8 8 0 1 0-1 7M20 4v6h-6',
  check: 'M4 12l5 5L20 6', external: 'M5 19 19 5M6 5h13v13',
}

export function icon(name) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg')
  const path = document.createElementNS(svg.namespaceURI, 'path')
  svg.setAttribute('aria-hidden', 'true')
  svg.setAttribute('viewBox', '0 0 24 24')
  svg.setAttribute('class', 'icon')
  path.setAttribute('d', paths[name])
  if (name === 'more') path.setAttribute('stroke-width', '3.6')
  svg.append(path)
  return svg
}

export function header(root = '') {
  const bar = document.querySelector('header')
  bar.innerHTML = `<strong><svg width="26" height="26" aria-hidden="true"><path fill="white" d="M0 8h5V3h20v6h-5v5h-5v4h6v5h-9v-5H7v5H1V12h11V8Z"/></svg><span>Relay</span></strong><nav></nav>`
  for (const [title, page, glyph] of [['Messages','inbox','chat'], ['Apps','apps','grid'], ['Settings','settings','settings']]) {
    const link = document.createElement('a')
    link.id = title.toLowerCase()
    link.title = link.ariaLabel = title
    link.href = `${root}#${page}`
    link.append(icon(glyph))
    if (page === 'settings' && root) link.ariaCurrent = 'true'
    ;(page === 'settings' ? bar : bar.querySelector('nav')).append(link)
  }
}
