const output = 'dist/code-spider'
const commands = [[process.execPath, 'build', 'src/index.ts', '--compile', '--outfile', output]]

// Bun may leave an invalid Mach-O signature after embedding the program.
// Sign the finished binary so macOS can execute it.
if (process.platform === 'darwin') {
  commands.push(['/usr/bin/codesign', '--force', '--sign', '-', output])
  commands.push(['/usr/bin/codesign', '--verify', output])
}

for (const command of commands) {
  const { exitCode } = Bun.spawnSync(command, { stdout: 'inherit', stderr: 'inherit' })
  if (exitCode !== 0) process.exit(exitCode)
}
