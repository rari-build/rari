export default function InPageLinksPage() {
  return (
    <div>
      <style>{'#answer:target { outline: 3px solid rgb(0, 128, 0); }'}</style>
      <nav>
        <a href="#answer">Same page</a> <a href="/in-page-links#answer">Full path</a>{' '}
        <a href="#caf%C3%A9">Encoded</a> <a href="/in-page-links/elsewhere">Elsewhere</a>
      </nav>
      <div style={{ height: 2000 }} />
      <details>
        <summary>Question</summary>
        <p id="answer" tabIndex={-1}>
          Answer
        </p>
      </details>
      <h2 id="café" tabIndex={-1}>
        Café
      </h2>
      <a {...{ name: 'named' }}>Named anchor</a> <a href="#top">Back to top</a>
      <div style={{ height: 2000 }} />
    </div>
  )
}
