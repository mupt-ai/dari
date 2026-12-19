# Custom Rules Router

A managed **Describe Your Router** configuration. The main tier has `route: rules`: Dari's selector applies the natural-language `when` rules to each request and routes among the tier's models when no rule matches. Subagent requests walk the `subagents` tier first, so they always run on DeepSeek.

## Create

```bash
dari auth login
dari router apply ./router.yaml
```

The spec restricts the reasoning levels offered for each model; a model must be listed the same way everywhere. An omitted `thinking_level` lets the selector choose an enabled level; this example pins each rule for clarity.
