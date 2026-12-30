const UPSTREAM = 'https://api-worker.example.invalid';
export function upstreamApi(context,path,request) {
 const env=context?.env||{};
 const url=new URL(path,UPSTREAM);
 if(url.origin!==UPSTREAM)throw Error('Invalid upstream');
 const headers=new Headers();
 if(request) for(const name of ['Content-Type','If-None-Match','X-Install-Id','User-Agent','CF-Connecting-IP']) { const v=request.headers.get(name);if(v)headers.set(name,v); }
 if(env.DICTIONARY_INTERNAL_TOKEN)headers.set('X-Dictionary-Internal',env.DICTIONARY_INTERNAL_TOKEN);
 if(request)headers.set('X-Dictionary-Web','1');
 const method=request?.method||'GET';
 const init={headers,method,body:['GET','HEAD'].includes(method)?null:request.body,redirect:'manual'};
 if (typeof env.API?.fetch !== 'function') return Promise.resolve(new Response(JSON.stringify({error:'API service unavailable'}),{status:503,headers:{'Content-Type':'application/json','Cache-Control':'no-store','Retry-After':'60'}}));
 return env.API.fetch(new Request(url,init));
}
