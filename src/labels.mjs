const labels = [
  {name: 'automated', color: '0969da', description: 'Opened by the daily repository scan'},
  {name: 'manual', color: '8250df', description: 'Submitted through an Issue form or a manual workflow'},
  {name: 'rejected', color: 'b42318', description: 'Skip this submission and prevent duplicate review requests'},
  {name: 'duplicate', color: 'cfd3d7', description: 'The project is already listed or another issue covers this request'},
  {name: 'superseded', color: 'cfd3d7', description: 'The repository changed or reverted before this review was completed'},
];

export const hasLabel = (issue, name) => issue.labels?.some(label =>
  (typeof label === 'string' ? label : label?.name)?.toLowerCase() === name);

export const isDeclined = issue => hasLabel(issue, 'rejected');

export async function ensureLabels(api) {
  const existing = new Set();
  for await (const label of api.pages('/labels')) existing.add(label.name.toLowerCase());
  for (const label of labels) {
    if (existing.has(label.name)) continue;
    try {
      await api.post('/labels', label);
    } catch (error) {
      // Another workflow may have created the same label concurrently.
      if (error.status !== 422) throw error;
      await api.get(`/labels/${label.name}`);
    }
  }
}

export function createRequest(api, request, automatic) {
  return api.post('/issues', {...request, labels: [automatic ? 'automated' : 'manual']});
}

export async function labelSubmission(api, issue) {
  if (issue.user?.login === 'github-actions[bot]') return;
  if (hasLabel(issue, 'manual')) return;
  await api.post(`/issues/${issue.number}/labels`, {labels: ['manual']});
}
