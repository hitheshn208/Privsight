wHACKiest — Brownie Challenge 1
Intelligent Commit Classification & Personalized README Generation
Problem Statement
Git repositories often have inconsistent commit messages and generic documentation that
fails to communicate what a project actually does.
Build a solution that improves repository management through two key functionalities using
Git pre-commit hooks and GitHub Actions.
1. Intelligent Commit Classification — Pre-commit Hooks
Build a pre-commit hook that automatically analyzes staged code changes, identifies the
nature of the changes, and determines the appropriate commit type using the wHACKiest
commit convention.
Prefix Purpose
whack New features
unbreak Bug fixes
polish UI/UX improvements
brainwave AI/ML implementations
experiment Experiments and prototypes
blueprint Architecture and refactoring
scribble Documentation
tune Performance improvements
checkpoint Testing and validation
Expected commit format: None
None
<prefix>: <description>
Examples:
whack: add google login
unbreak: resolve API timeout issue
brainwave: implement prediction pipeline
polish: improve dashboard layout
scribble: update installation guide
The hook should:
● Automatically inspect staged changes before a commit.
● Classify changes into the appropriate wHACKiest category.
● Generate a meaningful commit message based on the actual changes.
● Allow developers to review, edit and approve the suggested message before
committing.
● Handle ambiguous changes or changes belonging to multiple categories
appropriately.
2. Personalized README Generator — GitHub Actions
Build a GitHub Action that understands what a project is actually about and automatically
generates or updates its README.
It should:
● Understand the project's purpose using its hackathon problem statement and
repository contents.
● Identify its category, technologies and key functionalities.
● Generate a README with sections relevant to that particular project.
● Adapt documentation structure based on the project type.
● Avoid generic templates and preserve relevant existing documentation.
● Automatically run when relevant changes are pushed to the repository.
For example: ● An AI/ML project should have documentation covering its models, datasets and
evaluation metrics.
● A fintech project should focus on its financial use case, transaction workflows and
security considerations.
● A web application should cover its features, architecture, installation and usage.
● A developer tool should explain its installation, commands and integrations.
Expected Outcome
A reusable solution that integrates directly into a developer's workflow:
● Pre-commit hooks: Automatically understand code changes, classify them and
suggest meaningful commit messages.
● GitHub Actions: Automatically generate and maintain personalized README
documentation based on the project's identity and contents.
The solution should work across different repositories and project categories.
Make every commit count. Make every repository unique. Make it wHACKiest.