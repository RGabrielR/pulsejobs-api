const SAMPLES = [
  {
    name: 'Clean file',
    file: 'employees.csv',
    text: 'name,email,department,salary\nAna Torres,ana@example.com,Engineering,3200\nLeo Paz,leo@example.com,Design,2900\nMia Sosa,mia@example.com,Sales,2700',
  },
  {
    name: 'Messy headers',
    file: 'nomina.csv',
    text: 'Reporte de personal,,,\nNombre Completo,Correo Electrónico,Área,Sueldo Bruto\n  Ana Torres ,ANA@EXAMPLE.COM,engineering,3200.50\nLeo Paz,leo-at-example,design,2900\nMia Sosa,mia@example.com,,2700\n,sin.nombre@example.com,sales,0',
  },
  {
    name: 'Unknown columns',
    file: 'stock.csv',
    text: 'warehouse,bin,units,fragile\nNorth,A-12,40,false\nSouth,C-03,7,true',
  },
];
const FIELDS = ['name', 'email', 'department', 'salary'];
const FINISHED = new Set(['COMPLETED', 'PARTIALLY_COMPLETED', 'FAILED']);
const POLL_MS = 500;
const MAX_POLLS = 60;

const $ = (id) => document.getElementById(id);
let token = null;
let selected;

/** Uses textContent only: cell values come from untrusted files. */
function element(tag, text, className) {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  if (className) node.className = className;
  return node;
}

async function api(path, options = {}) {
  const response = await fetch(`/api${path}`, {
    ...options,
    headers: token ? { Authorization: `Bearer ${token}` } : {},
  });
  const body = await response.json().catch(() => null);
  if (response.ok) return body;
  if (response.status === 401) {
    token = null;
    throw new Error('Your demo session expired. Run the import again to start a new one.');
  }
  if (response.status === 429) throw new Error('Too many requests. Wait a minute and try again.');
  throw new Error([body?.error?.message ?? 'The API did not respond.'].flat().join('. '));
}

function setStatus(message, isError = false) {
  $('status').textContent = message;
  $('status').className = isError ? 'error' : '';
}

function select(sample) {
  selected = sample;
  $('preview').textContent = sample.text;
  for (const button of $('samples').children) {
    button.setAttribute('aria-pressed', String(button.textContent === sample.name));
  }
}

function renderMapping(job) {
  const { matches = [], missingCanonical = [] } = job.mappingSummary ?? {};
  const original = (header) => job.detectedHeaders?.[job.normalizedHeaders?.indexOf(header)] ?? header;
  const missing = missingCanonical.length > 0 ? ` Missing: ${missingCanonical.join(', ')}.` : '';
  $('mapping-summary').textContent =
    job.parserMode === 'CANONICAL'
      ? `Headers found on row ${job.headerRowIndex}.${missing}`
      : 'The columns are not the ones it expects, so it kept them as they are and flagged every row.';
  $('mapping').replaceChildren(
    ...matches.map(({ header, canonicalField, score }) => {
      const item = element('li');
      item.append(
        element('code', original(header)),
        element('span', '→'),
        element('code', canonicalField),
        element('small', `${Math.round(score * 100)}% match`),
      );
      return item;
    }),
  );
}

function renderRows(job, items) {
  const stats = {
    Clean: job.totalRows - job.failedRows - job.warningRows,
    Warnings: job.warningRows,
    Rejected: job.failedRows,
    'Processing time': `${new Date(job.finishedAt) - new Date(job.startedAt)} ms`,
  };
  $('stats').replaceChildren(
    ...Object.entries(stats).map(([label, value]) => {
      const group = element('div');
      group.append(element('dt', label), element('dd', String(value)));
      return group;
    }),
  );

  const columns = job.parserMode === 'CANONICAL' ? FIELDS : (job.normalizedHeaders ?? []);
  $('rows').replaceChildren(
    ...items.map((row) => {
      const data = row.normalizedData ?? {};
      const values = columns.filter((key) => data[key] != null).map((key) => `${key}: ${data[key]}`);
      const line = element('tr');
      line.append(
        element('td', String(row.rowNumber)),
        element('td', row.status.toLowerCase(), row.status),
        element('td', values.join(', ')),
        element('td', row.status === 'SUCCESS' ? '' : row.message),
      );
      return line;
    }),
  );
}

async function waitForJob(id) {
  for (let poll = 0; poll < MAX_POLLS; poll += 1) {
    const job = await api(`/jobs/${id}`);
    if (FINISHED.has(job.status)) return job;
    setStatus(`Job ${job.status.toLowerCase()}…`);
    await new Promise((resolve) => setTimeout(resolve, POLL_MS));
  }
  throw new Error('The job is taking too long. Try again in a moment.');
}

async function run(file) {
  $('run').disabled = true;
  $('file').disabled = true;
  $('output').hidden = true;
  try {
    if (!token) {
      setStatus('Starting a private session. The first one can take a few seconds…');
      token = (await api('/auth/demo', { method: 'POST' })).accessToken;
    }
    setStatus('Uploading…');
    const body = new FormData();
    body.append('file', file);
    const { id } = await api('/jobs/import', { method: 'POST', body });
    const job = await waitForJob(id);
    if (job.status === 'FAILED') throw new Error(job.lastError ?? 'The file could not be processed.');

    const { items, total } = await api(`/jobs/${id}/results?limit=100`);
    renderMapping(job);
    renderRows(job, items);
    $('output').hidden = false;
    setStatus(
      total > items.length
        ? `${file.name}: showing the first ${items.length} of ${total} rows.`
        : `${file.name}: ${total} rows processed.`,
    );
  } catch (error) {
    setStatus(error.message, true);
  } finally {
    $('run').disabled = false;
    $('file').disabled = false;
  }
}

$('samples').append(
  ...SAMPLES.map((sample) => {
    const button = element('button', sample.name);
    button.type = 'button';
    button.addEventListener('click', () => select(sample));
    return button;
  }),
);
$('run').addEventListener('click', () => run(new File([selected.text], selected.file, { type: 'text/csv' })));
$('file').addEventListener('change', ({ target }) => {
  if (target.files[0]) void run(target.files[0]);
  target.value = '';
});
select(SAMPLES[1]);
