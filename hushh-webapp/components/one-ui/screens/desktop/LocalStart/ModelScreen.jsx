import Paper, { Key } from './Paper';

/**
 * Picks and downloads the model One thinks with. Every word comes in ready to show.
 * @param {Record<string, any>} props
 */
export default function ModelScreen({
  title,
  text,
  models,
  more = [],
  selectedId,
  onSelect,
  progress,
  error,
  main,
  other,
  onBack,
  server,
}) {
  const row = (model) => (
    <label key={model.id} className="model">
      <input type="radio" name="model" checked={model.id === selectedId} disabled={model.blocked} onChange={() => onSelect(model.id)} />
      <span className="w">
        <span className="t">{model.name}</span>
        {model.lines.map((line) => (
          <span key={line} className="b">
            {line}
          </span>
        ))}
      </span>
    </label>
  );
  const pickedBelow = more.find(({ id }) => id === selectedId);
  return (
    <Paper title={title} onBack={onBack}>
      <p className="s">{text}</p>
      {models.length || more.length ? (
        <fieldset className="models" disabled={Boolean(progress)}>
          <legend>Models</legend>
          {models.map(row)}
          {more.length ? (
            <details className="more">
              <summary className="tap">
                {models.length ? 'More models' : 'See the models'} ({more.length})
                {pickedBelow ? <span className="b">{pickedBelow.name} picked</span> : null}
                <svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                  <path d="m6 9.5 6 6 6-6" />
                </svg>
              </summary>
              <div className="list">{more.map(row)}</div>
            </details>
          ) : null}
        </fieldset>
      ) : null}
      {progress ? (
        <div className="progress">
          <div role="progressbar" aria-label={progress.label} aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.floor(progress.part * 100)}>
            <i style={{ transform: `scaleX(${progress.part})` }} />
          </div>
          <p className="b">{progress.label}</p>
        </div>
      ) : null}
      {error ? (
        <p className="b" role="alert">
          {error}
        </p>
      ) : null}
      <div className="keys">
        {main ? (
          <Key gold={main.gold} onClick={main.onClick}>
            {main.label}
          </Key>
        ) : null}
        {server && !progress ? (
          <button type="button" className="plain tap" onClick={server.onClick}>
            {server.label}
          </button>
        ) : null}
        {other ? (
          <button type="button" className="plain tap" onClick={other.onClick}>
            {other.label}
          </button>
        ) : null}
      </div>
    </Paper>
  );
}
