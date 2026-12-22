# every Premium and index alert ever sent, from alerts-state history: did it obey the rules, what happened after
import json,sys,pandas as pd,numpy as np
S=sys.argv[1]
def ist(t): return pd.Timestamp(t).tz_convert('Asia/Kolkata').tz_localize(None)
out={}
for f in ['stocks-sharp.json','indices.json']:
    st=json.load(open(f'{S}/st_{f}')); seen={}; obs={}; exits={}; prev={}
    for t,j in st:
        T=ist(t); tr=j.get('tracked') or {}
        for k in (j.get('announced') or {}):
            if isinstance((j['announced']),dict) and k not in seen and k in tr: seen[k]=dict(at=T,**{q:tr[k].get(q) for q in ['ltp','spot','conviction','cushion','dte','lot','pop','margin','romReal','volume','kind']})
        for k,v in tr.items():
            if v and v.get('ltp'): obs.setdefault(k,[]).append((T,v['ltp'],v.get('spot')))
    r=[]
    for k,v in seen.items():
        s,e,K,ty=k.split('|'); o=[x for x in obs.get(k,[]) if x[0]>v['at']]
        r.append(dict(sym=s,exp=e,k=float(K),t=ty,**v,nobs=len(o),minl=min([x[1] for x in o],default=np.nan),maxl=max([x[1] for x in o],default=np.nan)))
    a=pd.DataFrame(r); a['exp']=pd.to_datetime(a.exp); a.to_parquet(f'{S}/al_{f[:-5]}.pq'); out[f]=a; print(f,len(a),a['at'].min(),a['at'].max(),a.groupby('t').size().to_dict(),'armed-at-start same minute',(a['at']==a['at'].min()).sum())
    print(a.groupby(a['at'].dt.to_period('W').dt.start_time.dt.date).size().to_dict())
