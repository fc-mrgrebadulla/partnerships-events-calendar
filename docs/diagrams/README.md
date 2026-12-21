# Diagrams

Figures 1 to 10 (Section II, Data Flow Diagrams), Figure 11 (Section IV, use case diagram), Figure 12 (Section V, entity relationship diagram) and Figure 13 (Section VI, deployment diagram) of the Partnerships Events Calendar system documentation.

Each figure has its Mermaid source (`.mmd`) and a rendered image (`.png`). To re-render one after editing it:

```bash
npx -p @mermaid-js/mermaid-cli mmdc -i fig02-logical-level0.mmd -o fig02-logical-level0.png -s 2 -b white
```

All diagrams use the ELK layout (`%%{init: {"layout": "elk"}}%%`), which mermaid.live also supports.
