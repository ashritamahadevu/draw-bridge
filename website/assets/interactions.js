(() => {
 const el=selector=>document.querySelector(selector)
 const filters=el('.team-filters')
 if(filters){
   const grid=el('#team-grid')
   const status=el('#team-status')
   const buttons=filters.querySelectorAll('button')
   buttons.forEach(button=>button.addEventListener('click',()=>{
     const role=button.dataset.role
     grid.dataset.filter=role
     buttons.forEach(other=>other.setAttribute('aria-pressed',String(other===button)))
     let count=0
     for(const member of grid.children){
       member.hidden=role!=='all'&&!member.dataset.roles.split(' ').includes(role)
       if(!member.hidden)count++
     }
     status.textContent=button.textContent+' — '+count+' team members'
   }))
   filters.hidden=false
 }
 const motion=el('[data-motion]')
 if(motion) {
   const setting=matchMedia('(prefers-reduced-motion: reduce)')
   let paused=setting.matches
   try {
     const preference=localStorage.getItem('drawbridge-motion')
     if(preference!==null)paused=preference==='paused'
   } catch {}
   function adjust(value){
     paused=value
     document.documentElement.dataset.motion=value?'paused':'playing'
     const label=value?'Play animation':'Pause animation'
     motion.setAttribute('aria-label',label)
     motion.title=label
   }
   adjust(paused)
   motion.hidden=false
   motion.addEventListener('click',()=>{
     adjust(!paused)
     try{localStorage.setItem('drawbridge-motion',paused?'paused':'playing')}catch{}
   })
   setting.addEventListener?.('change',e=>adjust(e.matches))
 }
 const form=el('[data-join]')
 if(form){
   const note=el('#form-status')
   const MSG={
     invalid_email:'That email doesn’t look right. Check it and try again.',
     not_configured:'Signups open very soon. Check back in a bit.',
     server_error:'Something went wrong on our end. Try again in a minute.',
     network:'Couldn’t reach the server. Check your connection and try again.'
   }
   const show=(text,ok)=>{
     if(!note)return
     note.textContent=text
     note.classList.toggle('ok',!!ok)
   }
   form.addEventListener('input',()=>show('',false))
   form.addEventListener('submit',async event=>{
     event.preventDefault()
     const data=Object.fromEntries(new FormData(form))
     data.source=form.dataset.source||''
     const email=String(data.email||'').trim()
     if(!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)){show(MSG.invalid_email,false);return}
     const btn=form.querySelector('button[type=submit]')
     const label=btn.textContent
     btn.disabled=true
     btn.textContent='Joining…'
     try{
       const res=await fetch('/api/waitlist',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(data)})
       const out=await res.json().catch(()=>({}))
       if(res.ok&&out.ok){
         form.reset()
         show(out.already?'You’re already on the list. We’ll be in touch.':'You’re on the list. We’ll email you at launch.',true)
       }else{
         show(MSG[out.error]||MSG.server_error,false)
       }
     }catch(_){
       show(MSG.network,false)
     }
     btn.disabled=false
     btn.textContent=label
   })
 }
 // Native controls supply keyboard navigation, seeking, CC and fullscreen.
 const modal=el('.cinema')
 const handleFailure=video=>video.addEventListener('error',()=>{
    const note=video.parentElement.querySelector('.video-error')
    if(note)note.hidden=false
 })
 const inline=el('.full-film video')
 if(inline)handleFailure(inline)
 if(modal && typeof modal.showModal==='function'){
   const player=modal.querySelector('.projection')
   const template=modal.querySelector('template')
   const close=modal.querySelector('.close-film')
   let video,opener
   function playDemo(event){
     if(event.button!==0||event.metaKey||event.altKey||event.ctrlKey||event.shiftKey)return
     event.preventDefault()
     opener=event.currentTarget
     if(!video){
       player.append(template.content.cloneNode(true))
       video=player.querySelector('video')
       handleFailure(video)
     }
     modal.showModal()
     video.play().catch(()=>{ /* The native play control remains available. */ })
   }
   document.querySelectorAll('a[href="demo.html"]').forEach(link=>{
      link.setAttribute('aria-haspopup','dialog')
      link.addEventListener('click',playDemo)
   })
   close.addEventListener('click',()=>modal.close())
   modal.addEventListener('click',event=>{
     if(event.target!==modal)return
     const rect=modal.getBoundingClientRect()
     if(event.clientX<rect.left||event.clientX>rect.right||event.clientY<rect.top||event.clientY>rect.bottom)modal.close()
   })
   modal.addEventListener('close',()=>{
     video?.pause()
     opener?.focus({preventScroll:true})
   })
   window.addEventListener('pagehide',()=>video?.pause())
 }
 const story=el('.walkthrough')
 if(!story)return
 const steps=Array.from(story.querySelectorAll('.step-title'))
 const chapters=Array.from(story.querySelectorAll('.chapter'))
 chapters.forEach((chapter,i)=>chapter.setAttribute('aria-hidden',String(i!==0)))
 story.classList.add('ready')
 const opening=el('.opening'),sky=el('.sky'),hills=el('.scene-hills .valley')
 const hero=el('.hero-content'),pin=el('.pin'),section=el('.sequence')
 const editor=el('.editor-visual')
 const cap=n=>Math.max(0,Math.min(n,1))
 const smooth=n=>{const x=cap(n);return x*x*(3-2*x)}
 let paused,pinned,tick=0,active=0,range=1,height=1
 function activate(index){
   if(active===index)return
   story.dataset.direction=index>active?'forward':'back'
   steps[active].removeAttribute('aria-current')
   chapters[active].setAttribute('aria-hidden','true')
   active=index
   chapters[active].setAttribute('aria-hidden','false')
   steps[active].setAttribute('aria-current','step')
   story.dataset.step=String(index)
 }
 function renderScroll(){
   tick=0
   if(paused)return
   const {top}=story.getBoundingClientRect()
   const leave=cap(1-top/height)
   if(top>=-height*.25){
      sky.style.transform='translate3d(0,'+(leave*height*.32)+'px,0)'
      hills.style.transform='translate3d(0,'+leave*9+'%,0) scale('+(1+leave*.1)+')'
      hero.style.opacity=1-smooth((leave-.32)/.57)
      hero.style.transform='translate3d(0,'+(leave*height*.095)+'px,0) scale('+(1-leave*.042)+')'
   }else{
      hero.style.opacity='1'
   }
   const enter=smooth((leave-.17)/.83)
   const scroll=cap(-top/range)
   if(pinned)activate(scroll<.30?0:scroll<.68?1:2)
   const progress=pinned?scroll:active/2
   // Reveal the headline before the editor. Leave a still interval around
   // each scroll destination so the text stays sharp while being read.
   const entry=smooth((leave-.08)/.62)
   const lift=smooth((progress-.14)/.18)-smooth((progress-.35)/.13)
   const land=smooth((progress-.54)/.15)-smooth((progress-.7)/.16)
   const slide=(1-entry)*-12 + (lift-land)*1.1
   story.style.setProperty('--headline-offset',slide.toFixed(3)+'vw')
   story.style.setProperty('--headline-cut',(100*(1-entry)).toFixed(2)+'%')
   story.style.setProperty('--reveal',cap((enter-.23)*1.29+progress*.8).toFixed(3))
   // Bring the same file forward when the gate falls, then settle it flat.
   const turn=(1-enter)*16 - lift*4 + land*2
   const pan=(1-enter)*-16 + lift*6 - land*3
   const scale=.76+.24*enter + lift*.045 + land*.032
   editor.style.transform='translate3d(0,'+((1-enter)*68)+'px,0) rotateX('+turn+'deg) rotateY('+pan+'deg) scale('+scale+')'
 }
 function schedule(){if(!tick&&!paused)tick=requestAnimationFrame(renderScroll)}
 function measure(){
   paused=document.documentElement.dataset.motion==='paused'
   // Only pin the sequence if every step fits, including at larger text sizes.
   story.classList.remove('pinned')
   height=Math.max(1,document.documentElement.clientHeight)
   const probe=opening.getBoundingClientRect().height
   const smallHeight=Math.min(height,probe)
   pinned=!paused&&section.offsetHeight+40<=smallHeight
   story.classList.toggle('pinned',pinned)
   if(pinned&&section.offsetHeight+16>pin.offsetHeight){
     pinned=false
     story.classList.remove('pinned')
   }
   range=Math.max(1,story.offsetHeight-pin.offsetHeight)
   if(paused){
      for(const node of [sky,hills,hero,editor])node.removeAttribute('style')
      for(const key of ['--reveal','--headline-offset','--headline-cut'])story.style.removeProperty(key)
   }else renderScroll()
 }
 for(const [index,button] of steps.entries()){
   button.disabled=false
   button.addEventListener('click',()=>{
     if(pinned){
       const top=story.getBoundingClientRect().top+window.scrollY
       const destination=top+range*[.07,.49,.91][index]
       window.scrollTo({top:destination,behavior:'smooth'})
     }else{
       activate(index)
       if(!paused)renderScroll()
     }
   })
 }
 let measuredWidth=window.innerWidth
 window.addEventListener('resize',()=>{
   // Ignore browser toolbar resize events on touch screens during scroll.
   if(window.innerWidth===measuredWidth && matchMedia('(pointer: coarse)').matches)return
   measuredWidth=window.innerWidth
   measure()
 })
 window.addEventListener('scroll',schedule,{passive:true})
 window.addEventListener('pageshow',measure)
 const observer=new MutationObserver(measure)
 observer.observe(document.documentElement,{attributes:true,attributeFilter:['data-motion']})
 document.fonts?.ready.then(measure)
 measure()
})()
