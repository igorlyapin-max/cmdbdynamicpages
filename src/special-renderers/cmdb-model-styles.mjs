export const modelViewStyles = `
  .cmdp-build-view,.cmdp-build-section{grid-template-columns:minmax(0,1fr)}
  .cmdp-build-view:has([data-model-heading]){gap:16px}
  .cmdp-build-view .cmdp-build-toolbar:has([data-model-reset]){
    position:sticky;top:var(--model-top,0px);z-index:12;background:var(--panel);align-items:center;
    flex-flow:row wrap;padding:6px 0;gap:8px
  }
  .cmdp-build-toolbar:has([data-model-reset]) .cmdp-build-toolbar-main{display:flex;align-items:center;flex-wrap:wrap;flex:1 1 auto;gap:4px 16px}
  .cmdp-build-toolbar:has([data-model-reset]) .cmdp-build-search{flex:1 1 200px;min-width:0}
  .cmdp-build-toolbar .cmdp-build-summary a{text-decoration:none;font-variant-numeric:tabular-nums}
  .cmdp-build-view a:hover{text-decoration:underline}
  .cmdp-build-section:has([data-model-heading]){gap:0}
  [data-model-heading]{display:flex;gap:6px 10px;align-items:center;flex-wrap:wrap;padding-block:4px 8px;font-size:13px}
  [data-model-heading] h2{font-size:16px;margin:0 6px 0 0}
  .cmdp-model-segment{display:inline-flex;max-width:100%;flex-wrap:wrap;gap:1px;border-radius:5px;background:var(--line);border:1px solid var(--line);overflow:hidden}
  .cmdp-model-segment button,[data-model-class-sort],[data-model-reset]{background:var(--panel);color:var(--text);padding:5px 10px;min-height:30px;font-size:13px}
  .cmdp-model-segment button{border:0;border-radius:0;min-width:32px}
  .cmdp-model-segment button[aria-pressed=true]{color:white;background:var(--accent)}
  .cmdp-model-segment button:hover:not(:disabled,[aria-pressed=true]),[data-model-reset]:hover:not(:disabled){background:var(--bg);color:var(--accent)}
  [data-model-class-sort]{margin-inline-start:auto}
  [data-model-sort],[data-model-class-sort]{display:inline-flex;align-items:center;gap:6px;vertical-align:middle;border:0;background:transparent;color:inherit}
  [data-model-sort]{padding:0;min-height:28px;font:inherit}
  [data-model-sort]:hover,[data-model-class-sort]:hover,[data-model-sort][data-direction]:not([data-direction="0"]){color:var(--accent)}
  [data-model-sort]::after,[data-model-class-sort]::after{content:'↕';width:1em;color:var(--muted)}
  .cmdp-build-view [data-direction="1"]::after{content:'↑';color:var(--accent)}
  .cmdp-build-view [data-direction="-1"]::after{content:'↓';color:var(--accent)}
  [data-model-branch]{position:relative;min-width:0}
  [data-model-branch]>.cmdp-build-panel,.cmdp-build-section:has([data-model-heading]) .cmdp-build-panel{border:0;border-block-start:1px solid var(--line);margin:0}
  [data-model-branch]>[data-cmdp-model-children]{margin-block:0;margin-inline-start:16px;padding-inline-start:8px}
  .cmdp-build-section:has([data-model-heading]) .cmdp-build-panel>summary{min-height:38px;padding:5px 10px;font-size:13px;background:var(--panel);overflow-wrap:anywhere}
  .cmdp-build-section [data-model-branch]>.cmdp-build-panel>summary[data-cmdp-model-class-title]{padding-inline-start:38px}
  .cmdp-build-section:has([data-model-heading]) .cmdp-build-panel>summary:hover,.cmdp-build-section:has([data-model-heading]) .cmdp-build-panel[open]>summary{background:var(--bg)}
  .cmdp-build-panel>[data-cmdp-model-class-title]:has([data-model-counts])::before{display:none}
  [data-model-counts]{margin-inline-start:auto;display:flex;gap:3px 18px;flex-wrap:wrap;font-size:12px;font-variant-numeric:tabular-nums;color:var(--muted)}
  [data-model-counts]>span{white-space:nowrap}
  [data-model-branch] summary code,.cmdp-model-group code{color:var(--muted);background:none;overflow-wrap:anywhere}
  [data-model-branch] .cmdp-build-title{color:var(--accent)}
  [data-model-expand],[data-model-group-toggle]{display:grid;place-content:center;width:34px;height:36px;border:0;padding:0;background:transparent;color:var(--accent)}
  [data-model-expand]{position:absolute;top:2px;left:1px}
  [data-model-expand]::before,[data-model-group-toggle]::before{content:'';width:7px;height:7px;border-right:2px solid;border-bottom:2px solid;transform:rotate(-45deg)}
  [data-model-expand][aria-expanded=true]::before,[data-model-group-toggle][aria-expanded=true]::before{transform:rotate(45deg)}
  [data-model-expand]:hover,[data-model-group-toggle]:hover{background:var(--bg)}
  [data-model-expand]:disabled{visibility:hidden}
  .cmdp-build-section:has([data-model-heading]) .table-wrap{max-width:100%;min-width:0;overflow-x:auto}
  .cmdp-build-section:has([data-model-heading]) .cmdp-build-table>thead th{white-space:nowrap;vertical-align:middle}
  .cmdp-build-table>tbody td:has(>.cmdp-build-links){padding:0}
  .cmdp-build-table>tbody>tr>th:has(>.cmdp-model-group){position:static;padding:0;background:var(--panel)}
  .cmdp-model-group{display:flex;align-items:center;gap:8px;font-size:13px;padding-inline-end:10px}
  .cmdp-model-group a,.cmdp-build-table td a{color:var(--accent)}
  .cmdp-model-group .pill{margin-inline-start:auto;font-variant-numeric:tabular-nums}
  .cmdp-build-table [data-model-detail]>td{padding:0 0 8px 18px;border-inline-start:2px solid var(--accent)}
  .cmdp-model-filters{display:flex;align-items:center;flex-wrap:wrap;padding:4px 8px;gap:4px}
  .cmdp-model-filters [data-model-remove]{margin:2px;padding:4px 8px;font-size:12px;color:var(--accent)}
  [data-model-target]{outline:2px solid var(--accent);outline-offset:-2px}
  @media(max-width:700px){
    .cmdp-build-toolbar:has([data-model-reset]) .cmdp-build-search{max-width:100%;width:auto;min-height:40px}
    .cmdp-build-toolbar:has([data-model-reset]) .cmdp-build-toolbar-main{flex-basis:100%}
    [data-model-heading]{gap:6px}
    [data-model-heading] h2{font-size:15px}
    [data-model-class-sort]{order:-1}
    #cmdp-build-classes [data-model-heading] h2{order:-2}
    #cmdp-build-classes [data-model-heading]::after{order:-1;content:'';flex-basis:100%}
    [data-model-counts]{margin:0;gap:2px 8px;flex-basis:100%}
    .cmdp-model-group .pill{margin-inline-start:4px}
    [data-model-branch]>[data-cmdp-model-children]{margin-inline-start:4px;padding-inline-start:3px}
    [data-model-expand],[data-model-group-toggle],.cmdp-model-segment button,[data-model-reset],[data-model-class-sort],[data-model-sort]{min-height:44px}
    .cmdp-model-segment button{padding-inline:7px}
    .cmdp-build-section:has([data-model-heading]) .cmdp-build-panel>summary{min-height:46px}
  }
  @media(max-height:480px){.cmdp-build-view .cmdp-build-toolbar:has([data-model-reset]){position:static}}
`;
