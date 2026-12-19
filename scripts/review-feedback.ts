const [repo, pr, ...extra] = process.argv.slice(2)
if (!repo || !/^[\w.-]+\/[\w.-]+$/.test(repo) || !pr || !/^[1-9]\d*$/.test(pr) || extra.length) {
  console.error('Usage: bun scripts/review-feedback.ts <owner/repo> <pr-number>')
  process.exit(1)
}

const response = Bun.spawnSync(['gh', 'api', '--paginate', '--slurp', `repos/${repo}/pulls/${pr}/comments`], { stderr: 'inherit' })
if (response.exitCode !== 0) process.exit(response.exitCode)
type Comment = {
  body: string
  user: { login: string }
  html_url: string
  path: string
  reactions: { '+1': number; '-1': number }
}
const comments = (JSON.parse(response.stdout.toString()) as Comment[][]).flat()
const findings = comments.flatMap(comment => {
  const marker = /^<!-- code-spider-behavior:([0-9a-f]{16}):[0-9a-f]+ -->/.exec(comment.body)
  if (!marker || !['github-actions', 'github-actions[bot]'].includes(comment.user.login)) return []
  return [{
    fingerprint: marker[1], path: comment.path, url: comment.html_url,
    useful: comment.reactions['+1'], unhelpful: comment.reactions['-1'],
  }]
})
const voted = findings.filter(item => item.useful + item.unhelpful > 0)
console.log(JSON.stringify({
  repository: repo, pullRequest: Number(pr), published: findings.length, withFeedback: voted.length,
  usefulVotes: voted.reduce((sum, item) => sum + item.useful, 0),
  unhelpfulVotes: voted.reduce((sum, item) => sum + item.unhelpful, 0),
  findings,
}, null, 2))
