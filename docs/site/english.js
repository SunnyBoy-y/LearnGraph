// The English edition is a getting-started guide. Link to the complete
// Chinese developer reference rather than silently dropping deep links.
(() => {
  if (new URLSearchParams(location.search).get('lang') !== 'en') return;
  const $ = selector => document.querySelector(selector);
  const chapters = {
    overview: ['Welcome', `<div class="guide-banner">
            <h1>LearnGraph Docs</h1>
            <p>Set up a workspace and use your own notes for a first lesson.</p>
          </div>
          <h3>Choose an edition</h3>
          <div class="pathways">
            <a href="#desktop"><svg aria-hidden="true"><use href="#i-monitor"/></svg>Windows<small>Local desktop app</small><svg aria-hidden="true"><use href="#i-arrow-up-right"/></svg></a>
            <a href="#deployment"><svg aria-hidden="true"><use href="#i-server"/></svg>Docker<small>Share a server</small><svg aria-hidden="true"><use href="#i-arrow-up-right"/></svg></a>
            <a href="#android"><svg aria-hidden="true"><use href="#i-smartphone"/></svg>Android<small>Connect to a server</small><svg aria-hidden="true"><use href="#i-arrow-up-right"/></svg></a>
          </div>
      <h3>Run your first lesson</h3><p>Configure a chat model, then <a href="#workspace">open a document</a>. Ask for one concept and an example before building a <a href="#learning-workflow">knowledge graph</a>.</p>
      <h3>For developers</h3><p>See the <a href="https://github.com/SunnyBoy-y/LearnGraph#-development--checks">development commands</a> or open the full <a href="guide.html#architecture">architecture reference in Chinese</a>.</p>`],
    desktop: ['Windows desktop', `<p>For one learner on one PC, use the Windows EXE. No Docker server is needed.</p><h3>Set up your workspace</h3><p>Check the Windows packages and instructions on <a href="https://github.com/SunnyBoy-y/LearnGraph/releases">GitHub Releases ↗</a>. Run the desktop app, configure a chat model in Settings, and send a short test message.</p><h3>Learn from a file</h3><p>Select a PDF on your computer. Once the document is ready, try asking:</p><blockquote>Use only section two. Identify three key ideas and their page numbers. Explain the first one and ask me a question before continuing.</blockquote><h3>Privacy and permissions</h3><p>Desktop tools run with your Windows user permissions, not in the server’s Docker sandbox. Check commands before running them. If you use a cloud model, relevant file contents may be sent to that provider.</p>`],
    deployment: ['Docker deployment', `<p>Install Docker with Compose and Git. Run these commands on the host:</p>${$('#deployment .code-block').outerHTML}<h3>Set up the administrator</h3><p>Open <code>http://127.0.0.1:18000</code> on the host. Register the first account locally before exposing the service to the network. This account becomes the system administrator. Other users should sign in with separate accounts.</p><h3>Access and backups</h3><p>The web UI and API use port 18000. Interactive previews use 18001. Back up the database, uploads and master key before upgrading. See the <a href="https://github.com/SunnyBoy-y/LearnGraph/blob/main/docs/deployment-and-updates.md">deployment reference (中文)</a>.</p>`],
    android: ['Android client', `<p>The APK needs a running <a href="#deployment">Docker deployment</a>. The phone does not host its own server.</p><h3>Connect</h3><p>Install the APK, enter a server URL reachable from your phone, then sign in with your account. Do not use 127.0.0.1: on a phone that address points to the phone itself.</p><h3>Troubleshooting</h3><p>Try opening the server URL in your phone’s browser. Check that the server listens on the correct interface and that both the main site and the interactive preview address are reachable.</p>`],
    'learning-workflow': ['Your first graph', `<p>Start with a specific goal: “Help me explain gradient descent using the notes I just added.”</p><h3>Review the proposal</h3><p>Check the scope and prerequisite links. Ask for changes before confirming the graph.</p><h3>Practise a node</h3><p>Select a concept, ask for a worked example and try a question without hints. Use the result to decide what to revisit. Reading a file alone is not evidence of mastery.</p>`],
    workspace: ['Documents and chat', `<p>Choose a file in the conversation and wait for it to finish processing. Ask about a named section, page or term to keep the answer grounded.</p><h3>Check the source</h3><p>Compare the explanation to the original passage in the workspace. If you need another example, stay in the same conversation and ask for a contrasting case.</p>`],
    voice: ['Voice setup', `<p>Full-duplex calls need a chat model and Alibaba DashScope for real-time speech recognition.</p><h3>Microphone</h3><p>Allow microphone access on HTTPS or localhost. If the browser blocks recording, check both site and operating system permissions.</p><h3>Playback</h3><p>In Settings → Voice & Audio, choose a system voice, local Kokoro, or Volcengine TTS. Save and reconnect. Kokoro downloads its model on first use.</p>`],
    subapps: ['Interactive sub-apps', `<p>Ask the assistant for an experiment with one variable you can control.</p><blockquote>Build a plot of y = ax². Give me a slider for a and let me predict what happens when the sign changes.</blockquote><h3>Check your prediction</h3><p>Move the slider and compare the curve with your prediction. Ask the tutor to explain the discrepancy. On Docker, check the preview address if the experiment does not load.</p>`]
  };
  const current = location.hash.slice(1);
  if (current && !Object.hasOwn(chapters,current.replace(/-\d+$/, ''))) {
    location.replace('guide.html'+location.hash);
    return;
  }
  document.documentElement.lang='en';
  $('.brand').href='index.html?lang=en';
  $('.brand-context').textContent='Documentation';
  $('.language').textContent='中文';
  $('.language').href='guide.html';
  $('.skip-link').textContent='Skip to content';
  $('.sidebar-kicker').textContent='Documentation';
  $('.sidebar-footer').innerHTML='<a href="guide.html#architecture">Developer reference (中文) ↗</a>';
  $('.primary-nav').setAttribute('aria-label','Documentation');
  $('.primary-nav').innerHTML=Object.entries(chapters).map(([id,[title]])=>{
    const group=id==='overview'?'<div class="nav-group"><p>Get started</p>':id==='learning-workflow'?'</div><div class="nav-group"><p>Study tools</p>':'';
    return `${group}<a href="#${id}">${title}</a>`;
  }).join('')+'</div>';
  $('main').innerHTML=Object.entries(chapters).map(([id,[title,html]])=>`<section class="doc-section" id="${id}" data-title="${title}">${id==='overview'?'':`<h2>${title}</h2>`}${html}</section>`).join('');
  $('.toc-inner p').textContent='On this page';
  $('.toc-top').textContent='Back to top ↑';
  $('.search-trigger span').textContent='Search docs';
  $('[data-search-input]').placeholder='Search the guide…';
  $('[data-copy-code]').textContent='Copy';
  $('[data-menu-toggle]').setAttribute('aria-label','Chapters');
  $('.search-dialog').setAttribute('aria-label','Search docs');
  $('[data-close-search]').setAttribute('aria-label','Close');
})();
