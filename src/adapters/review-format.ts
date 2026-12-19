const reviewEvidence = {
  type: 'object', required: ['path', 'line', 'quote'],
  properties: { path: { type: 'string' }, line: { type: 'integer' }, quote: { type: 'string' } },
}
export const reviewFormat = {
  type: 'object', required: ['findings', 'criteria'],
  properties: {
    findings: { type: 'array', items: {
      type: 'object', required: ['title', 'summary', 'evidence'],
      properties: {
        title: { type: 'string' }, summary: { type: 'string' }, evidence: reviewEvidence,
        suggestion: { type: 'object', required: ['startLine', 'endLine', 'replacement'],
          properties: { startLine: { type: 'integer' }, endLine: { type: 'integer' }, replacement: { type: 'string' } } },
      },
    } },
    criteria: { type: 'array', items: {
      type: 'object', required: ['id', 'status', 'reason'],
      properties: {
        id: { type: 'integer' }, status: { enum: ['addressed', 'missing', 'unclear'] },
        reason: { type: 'string' }, evidence: reviewEvidence,
      },
    } },
  },
}
