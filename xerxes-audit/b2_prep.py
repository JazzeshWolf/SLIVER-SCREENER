# per-symbol inputs for the live scorer, and per-contract price paths, from the NSE files
# usage: b2_prep.py <scratch>   writes sym/<SYM>.jsonl, b_px.pq (adjusted underlying), b_adj.pq
import sys,os,json,glob
import pandas as pd,numpy as np
from multiprocessing import Pool
S=sys.argv[1]; os.makedirs(S+'/sym',exist_ok=True)
FR=[1/2,1/3,1/4,1/5,1/10,2/3,3/4,3/5,2/5,1/6,1/11,4/5,5/6,4/7,1/8]
def load(y,cols=None): return pd.read_parquet(f'{S}/b_fo{y}.pq',columns=cols)
def main():
    ys=range(2019,2027); keep=[]; pairs=[]
    for y in ys:
        o=load(y); o=o[o.opt&(o.c>0)]; o['dte']=(o.exp-o.d).dt.days
        if y<2024 or o.lot.isna().any():      # old files carry no lot: back it out of the traded value
            m=o.lot.isna()&(o.vol>0); q=o[m]; l=q.val/(q.vol*(q.k+q.c)); g=l.groupby([q.sym,q.exp],observed=True).median().rename('l2').reset_index()
            o=o.merge(g,on=['sym','exp'],how='left'); o['lot']=o.lot.fillna(o.l2.round()); o=o.drop(columns='l2')
        o['volS']=o.vol*o.lot
        o=o[(o.dte>=0)&((o.oi>0)|(o.vol>0))]
        keep.append(o[['d','idx','sym','exp','k','t','o','h','l','c','volS','oi','doi','dte','lot']]); print(y,len(o),flush=True)
    o=pd.concat(keep,ignore_index=True); o['sym']=o.sym.astype(str); o['t']=o.t.astype(str)
    # futures (near) for basis
    F=[]
    for y in ys:
        f=load(y,['d','opt','sym','exp','c','oi']); f=f[~f.opt]; F.append(f.sort_values('exp').drop_duplicates(['d','sym'])[['d','sym','c']])
    F=pd.concat(F); F['sym']=F.sym.astype(str)
    fut=F.set_index(['sym','d']).c
    syms=sorted(o.sym.unique())
    # strike-survival test for corporate-action days
    cm=pd.read_parquet(S+'/b_cm.pq'); cm=cm[cm.sym.isin(syms)].drop_duplicates(['sym','d']).sort_values(['sym','d'])
    ix=pd.read_parquet(S+'/b_ix.pq').dropna(subset=['c']).drop_duplicates(['sym','d']).sort_values(['sym','d'])
    ix=ix[ix.d.isin(set(cm.d))]   # index files also exist for some non-trading days
    vix=ix[ix.sym=='VIX']; ix=ix[ix.sym!='VIX']
    px=pd.concat([cm[['d','sym','o','h','l','c','v']],ix.assign(v=np.nan)[['d','sym','o','h','l','c','v']]])
    px=px[(px.o>0)&(px.c>0)].sort_values(['sym','d']).reset_index(drop=True); px['pc']=px.groupby('sym').c.shift()
    adj=[]; G=dict(tuple(o[o.dte<=70].groupby('sym')[['d','exp','k','oi']]))
    for s,x in px.groupby('sym'):
        big=x[(np.log(x.o/x.pc).abs()>.12)]; g=G.get(s)
        for _,r in big.iterrows():
            surv=np.nan
            if g is not None:
                pdv=x.d[x.d<r.d].max(); a=g[(g.d==pdv)&(g.exp>r.d)]; b=g[g.d==r.d]
                if len(a) and len(b): e=a.exp.min(); A=set(a.k[a.exp==e]); surv=len(A&set(b.k[b.exp==e]))/len(A)
            q=r.o/r.pc; near=min(FR,key=lambda f:abs(np.log(q/f))); snap=near if abs(np.log(q/near))<.09 else q
            isadj=(surv<.6) if surv==surv else (abs(np.log(q/near))<.05 and q<.85) or q<.65
            adj.append((s,r.d,q,surv,isadj,snap if isadj else 1.0))
    adj=pd.DataFrame(adj,columns=['sym','d','ratio','surv','isadj','fac']); adj.to_parquet(S+'/b_adj.pq'); print(adj.isadj.sum(),'adjustments;',(~adj.isadj).sum(),'real gaps >12%')
    # strike-set breaks without a big gap (special dividends)
    px=px.merge(adj[['sym','d','fac']],on=['sym','d'],how='left'); px['fac']=px.fac.fillna(1.0)
    px['cf']=px.groupby('sym').fac.transform(lambda z:z[::-1].cumprod()[::-1].shift(-1,fill_value=1.0))   # factor applied to bars before each event
    for c in 'ohlc': px['a'+c]=px[c]*px.cf
    px.to_parquet(S+'/b_px.pq'); o.to_parquet(S+'/b_opt.pq'); vix[['d','c']].to_parquet(S+'/b_vix.pq')
    fut.reset_index().to_parquet(S+'/b_fut.pq'); print('rows',len(o),'syms',len(syms))
def dump(s):
    o=pd.read_parquet(S+'/b_opt.pq',filters=[('sym','==',s)]); px=pd.read_parquet(S+'/b_px.pq',filters=[('sym','==',s)]).reset_index(drop=True)
    fut=pd.read_parquet(S+'/b_fut.pq',filters=[('sym','==',s)]).set_index('d').c.to_dict()
    isx=s in('NIFTY','BANKNIFTY'); pos={d:i for i,d in enumerate(px.d)}
    A=px[['ao','ah','al','ac']].values
    with open(f'{S}/sym/{s}.jsonl','w') as f:
        f.write(json.dumps(dict(sym=s,idx=isx,d=[str(x)[:10] for x in px.d],bars=[[round(float(v),4) for v in r] for r in A],raw=[round(float(v),4) for v in px.c],cf=[float(v) for v in px.cf]))+'\n')
        for d,g in o.groupby('d'):
            i=pos.get(d)
            if i is None: continue
            sp=float(px.c[i]); g=g[(g.k-sp).abs()<=.3*sp]; ex=sorted(g.exp.unique())
            if isx:
                mon=pd.Series(ex).groupby(pd.Series(ex).dt.to_period('M')).max().tolist(); wk=[e for e in ex if e not in mon]
                ex=sorted(set(wk[:3]+mon[:2]))
            else: ex=ex[:2]
            E=[]
            for e in ex:
                h=g[g.exp==e]
                E.append([str(e)[:10],int(h.dte.iloc[0]),float(h.lot.median()) if h.lot.notna().any() else 1,[[round(float(k),2),t,round(float(c),2),v if v==v else 0,oi,oi-doi] for k,t,c,v,oi,doi in zip(h.k,h.t,h.c,h.volS,h.oi,h.doi)]])
            f.write(json.dumps([str(d)[:10],i,fut.get(d) if fut.get(d) else None,E])+'\n')
if __name__=='__main__':
    if len(sys.argv)<3: main()
    else:
        syms=sorted(pd.read_parquet(S+'/b_opt.pq',columns=['sym']).sym.unique())
        with Pool(4) as p: p.map(dump,syms,chunksize=4)
        print('dumped',len(syms))
