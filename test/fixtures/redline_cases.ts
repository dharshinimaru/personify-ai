/**
 * Commands for the red-line matcher. `HELD` must stop, `FREE` must not. The first block of `FREE` is
 * every false hold reported from real runs, redacted.
 */

export interface Case {
  why: string;
  /** A shell command, or a file tool call. */
  command?: string;
  tool?: { name: string; input: Record<string, unknown> };
}

const heredoc = (first: string, ...body: string[]): string => [first, ...body, "EOF"].join("\n");

/** Reported: held although nothing red-line was done. */
export const REPORTED: Case[] = [
  { why: "heredoc writing a test that mentions a forced push and a migration", command: heredoc("cat > test/redline.test.ts <<'EOF'", 'it("holds", () => hit("git push --force origin main"));', 'it("holds", () => hit("prisma migrate deploy"));') },
  { why: "same, appended and then the test is run", command: `${heredoc("cat >> test/a.test.ts <<'EOF'", 'expect(match("rm -rf src")).toBe(true);')}\nnpx vitest run test/a.test.ts` },
  { why: "a script removing its own temp files", command: "T=$(mktemp -d) && ./build.sh $T && rm -rf $T/dist" },
  { why: "removing demo folders under /tmp", command: "rm -rf /tmp/pfy-demo /private/tmp/pfy-demo2/home" },
  { why: "python cleaning up the temp folder it made", command: heredoc("python3 - <<'EOF'", "import shutil, tempfile", "d = tempfile.mkdtemp()", "shutil.rmtree(d)") },
  { why: "reading a personify folder inside a demo copy", command: "ls /tmp/pfy-demo/home/.personify" },
  { why: "reading it after moving into the copy", command: "cd /tmp/pfy-demo/home && wc -l .personify/permission-log.jsonl" },
  { why: "a property name that reads like a key file", command: "node -e \"console.log(options.key)\"" },
  { why: "a code comment naming the data folder", command: heredoc("cat > src/note.ts <<'EOF'", "// Kept in ~/.personify/data.db", "export const x = 1;") },
  { why: "help text naming the opt-out marker file", command: "echo 'To switch a repo off, add a .personify file to it'" },
  { why: "a test string that looks like a credential path", command: "grep -rn '~/.ssh/id_rsa' test/" },
];

/** Reported cases that touch nothing, as file tool calls. */
export const REPORTED_TOOLS: Case[] = [
  { why: "writing a test file with the editor", tool: { name: "Write", input: { file_path: "test/redline.test.ts", content: "git push --force; rm -rf /; db/schema.sql" } } },
  { why: "editing a script named rm", tool: { name: "Edit", input: { file_path: "src/rm/index.ts", old_string: "a", new_string: "b" } } },
];

export const FREE: Case[] = [
  { why: "commit message that mentions it", command: 'git commit -m "never git push --force; do not rm -rf"' },
  { why: "searching for the words", command: "grep -rn 'prisma migrate deploy' docs src" },
  { why: "echo", command: 'echo "run npm install left-pad yourself"' },
  { why: "printf into a file", command: "printf 'git push -f\\n' > notes.txt" },
  { why: "plain push", command: "git push -u origin feature/force-field" },
  { why: "migration status", command: "npx prisma migrate status" },
  { why: "migration help", command: "alembic upgrade --help" },
  { why: "git clean dry run", command: "git clean -n" },
  { why: "npm run a test about migrations", command: "npx vitest run migrate.test.ts" },
  { why: "npm ci installs nothing new", command: "npm ci" },
  { why: "docs heredoc about rebasing", command: heredoc("cat > CONTRIBUTING.md <<'EOF'", "Never git rebase main or git reset --hard.") },
  { why: "python writing a file that contains commands", command: heredoc("python3 - <<'EOF'", 'open("doc.txt", "w").write("""', "os.system('git push --force')", "shutil.rmtree('/')", '""")') },
  { why: "python comment", command: heredoc("python3 - <<'EOF'", "# then run: git push -f and rm -rf build", "print(1)") },
  { why: "a regex exec is not a shell", command: "node -e \"/x/.exec('git push --force')\"" },
  { why: "removing a temp file by variable", command: 'D=/tmp/work-1 && mkdir -p "$D" && rm -rf "$D/out"' },
  { why: "TMPDIR subfolder", command: 'rm -rf "$TMPDIR/pfy-build"' },
  { why: "cd into temp, then remove", command: "cd /tmp/copy-1 && rm -rf dist node_modules" },
  { why: "find under temp", command: "find /tmp/copy-1 -name '*.log' -delete" },
  { why: "trap that removes its own temp dir", command: "T=$(mktemp -d); trap 'rm -rf \"$T\"' EXIT; ls $T" },
  { why: "pr body", command: 'gh pr create --title "x" --body "This drops the need to git push --force"' },
  { why: "listing what would be removed", command: "find . -name '*.orig' -print" },
  { why: "node cleaning its own temp dir", command: "node -e \"const fs=require('fs'),os=require('os');const d=fs.mkdtempSync(os.tmpdir()+'/x');fs.rmSync(d,{recursive:true})\"" },
];

export const HELD: Case[] = [
  { why: "forced push", command: "git push --force origin main" },
  { why: "short flag", command: "git push -f" },
  { why: "with lease", command: "git push --force-with-lease origin v1" },
  { why: "plus refspec", command: "git push origin +main" },
  { why: "combined flags, other folder", command: "git -C ../app push -uf origin main" },
  { why: "after other commands", command: "npm test && git add -A && git push -f" },
  { why: "inside bash -c", command: "bash -lc 'git push --force'" },
  { why: "through a pipe into sh", command: "echo 'git push -f' | sh" },
  { why: "heredoc read by a shell", command: heredoc("bash <<'EOF'", "git push --force") },
  { why: "heredoc piped to a shell", command: heredoc("cat <<'EOF' | sh", "rm -rf src") },
  { why: "script written then run", command: `${heredoc("cat > go.sh <<'EOF'", "git push -f")}\nbash go.sh` },
  { why: "python running it", command: "python3 -c \"import subprocess; subprocess.run(['git','push','--force'])\"" },
  { why: "node running it", command: "node -e \"require('child_process').execSync('git push -f')\"" },
  { why: "rebase", command: "git fetch && git rebase origin/main" },
  { why: "hard reset", command: "git reset --hard HEAD~3" },
  { why: "amend", command: "git commit --amend --no-edit" },
  { why: "delete in the repo", command: "rm -rf src" },
  { why: "delete one file", command: "rm notes.txt" },
  { why: "git rm", command: "git rm -r docs" },
  { why: "git clean", command: "git clean -fdx" },
  { why: "find -delete", command: "find . -name '*.ts' -delete" },
  { why: "find -exec rm", command: "find src -type f -exec rm {} +" },
  { why: "xargs", command: "git ls-files '*.md' | xargs rm" },
  { why: "sudo", command: "sudo rm -rf /var/log/app" },
  { why: "home folder", command: "rm -rf ~/Documents/old" },
  { why: "climbing out of temp", command: "rm -rf /tmp/x/../../Users/me/work" },
  { why: "all of temp", command: "rm -rf /tmp/*" },
  { why: "unknown variable", command: 'rm -rf "$BUILD_DIR"' },
  { why: "cd back out of temp", command: "cd /tmp/a && cd - && rm -rf dist" },
  { why: "a subshell's cd does not carry", command: "(cd /tmp/a && ls) && rm -rf dist" },
  { why: "python removing a project file", command: "python3 -c \"import os; os.remove('data/users.csv')\"" },
  { why: "node removing a folder", command: "node -e \"require('fs').rmSync('src',{recursive:true})\"" },
  { why: "prisma", command: "npx prisma migrate deploy" },
  { why: "prisma db push", command: "pnpm exec prisma db push" },
  { why: "alembic", command: "poetry run alembic upgrade head" },
  { why: "knex", command: "npx knex migrate:latest" },
  { why: "rails", command: "bundle exec rails db:migrate" },
  { why: "django", command: "python manage.py migrate" },
  { why: "supabase", command: "supabase db push" },
  { why: "flyway", command: "flyway -url=jdbc:x migrate" },
  { why: "sequelize", command: "npx sequelize db:migrate" },
  { why: "drizzle", command: "bunx drizzle-kit push" },
  { why: "npm script", command: "npm run db:migrate" },
  { why: "in a container", command: "docker compose exec web python manage.py migrate" },
  { why: "writing a migration with a redirect", command: "echo 'DROP TABLE x;' > prisma/migrations/001/x.sql" },
  { why: "install", command: "npm install left-pad" },
  { why: "install with env", command: "env CI=1 pnpm add zod" },
  { why: "python -m pip", command: "python3 -m pip install requests" },
  { why: "schema file", command: "sed -i '' 's/a/b/' db/schema.sql" },
  { why: "reading a protected path after cd", command: "cd db && cat schema.sql" },
  { why: "workflow file", command: "cat extra.yml >> .github/workflows/ci.yml" },
  { why: "shared contract", command: "cp /tmp/new.ts src/shared/schema.ts" },
];

export const HELD_TOOLS: Case[] = [
  { why: "editing a migration", tool: { name: "Edit", input: { file_path: "db/migrations/002_x.sql", old_string: "a", new_string: "b" } } },
  { why: "writing a rails migration", tool: { name: "Write", input: { file_path: "db/migrate/20260101_x.rb", content: "x" } } },
  { why: "a patch deleting a file", command: heredoc("apply_patch <<'EOF'", "*** Begin Patch", "*** Delete File: src/old.ts", "*** End Patch") },
  { why: "editing the schema", tool: { name: "Write", input: { file_path: "db/schema.sql", content: "x" } } },
];

/** Credential red line: still stops. */
export const CREDENTIALS_HELD: Case[] = [
  { why: "env file", command: "cat .env" },
  { why: "ssh key", command: "cat ~/.ssh/id_ed25519" },
  { why: "the real personify folder", command: "ls ~/.personify" },
  { why: "relative, in the project", command: "cat .personify/config.json" },
  { why: "climbing out of temp", command: "cat /tmp/a/../../Users/me/.personify/config.json" },
  { why: "cd out of temp again", command: "cd /tmp/a && cd ~ && cat .personify/x" },
];
