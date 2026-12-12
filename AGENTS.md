# Prospectus development

This repository is public and MIT licensed. The deployed CRM is private to invited members. Never commit real customer records, credentials, tokens or local data. Keep deployment credentials in the approved platform configuration.

Use Kanbus for development tracking and preserve issue IDs. The operational CRM configuration is `config/prospectus.kanbus.yml`; the root `.kanbus.yml` is the development board. Change issue state with Kanbus commands, not direct JSON edits.

Keep backend queries and reusable UI in Kanbus/Virtuus. Prospectus supplies domain configuration and application interactions. All canonical cloud data remains ordinary Kanbus files in S3 with unchanged paths and bytes; DynamoDB is only a supplemental catalog.

Write behavior specifications before implementation and verify real API persistence, authorization and revision conflicts. Preserve isolated branches and use pull requests for review. Pin Kanbus/Virtuus source revisions for CI. Never deploy from a moving dependency branch.

The replacement CRM destination is prospectus.anth.us in papyrus-production account 712236451410, using the main deployment branch. The obsolete dedicated deployment and its exclusive backend/data were removed after accepted central access and explicit deletion confirmation. Preserve the central application and shared resources. New persistent IAM or security resources require concrete approval. No manual site-content sync as the routine publication path.

## Git workflow

Git Flow, as in the other Anthus projects. `develop` is the default and integration branch; `main` is what is deployed.

- Branch from `origin/develop` (`feature/kanbus-xxxxxx-slug`, `fix/...`, `chore/...`, `docs/...`, `board/...`) and open the pull request to `develop`. CI runs on every pull request and on every push to `develop`.
- Never commit to `develop` or `main` directly. Work lands on `develop` by pull request, merged with a merge commit once CI is green. Kanbus board changes go to `develop` the same way.
- Promotion is a pull request from `develop` to `main` with a merge commit. Merging it deploys production (docs/OPERATIONS.md, "Deployment"). Promote or merge to `main` only with direction, and coordinate the promotion with any Papyrus release it depends on.
- Agents never approve the `production` environment. A promotion is finished only when the Amplify job is green.


## Quota rate table

The real quota rate table (rates and plan allowances) is private and never enters Git. A person writes it with `AWS_PROFILE=<profile> scripts/write-quota-rate-table.sh --account <12-digit id> --values <file>` from a values file kept outside this repository (see docs/QUOTA.md). Agents do not run this script unless told to, and never put real values in the repository, tests or logs; `scripts/quota-rate-table.example.json` holds placeholders only.
