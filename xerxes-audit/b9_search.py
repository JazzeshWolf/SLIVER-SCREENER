# the one search. 96 combinations, chosen on 2019-22, holdout read once
import sys; sys.path.insert(0,__file__.rsplit('/',1)[0]); from lib import *; import b6_report as R
from multiprocessing import Pool
S=sys.argv[1]; last=pd.Timestamp('2026-12-21')
G=[(b,r,c,h) for b in (1.2,1.5,1.75,2.) for r in (2,3) for c in (0,65) for h in (14,20)]; EX=('take50','take50_stop3','stop3')
def entries(x,g):
    b,r,c,h=g; q=x[(x.cush>=b)&(x.rom>=r)&(x.conv>=c)&x.dte.between(5,h)]
    return q.sort_values(['d','conv'],ascending=[True,False]).drop_duplicates(['sym','exp'])
def nextopen(E,P):
    E=E.reset_index(drop=True).copy(); E['k']=E.k.astype(float).round(2); key,pth=P.paths(E); cid=E.assign(exp=E.exp.astype('datetime64[us]')).merge(key,on=['sym','exp','k','t'],how='left').cid.values; a=[];b=[];c=[]
    for i,(d,s) in enumerate(zip(E.d.values,E.sym)):
        u=P.u[s]; f=u.index[u.index.searchsorted(pd.Timestamp(d),side='right'):][:1]; ok=False
        if len(f) and cid[i]==cid[i] and cid[i] in pth:
            dd,m=pth[cid[i]]; q=np.searchsorted(dd,f[0].to_datetime64()); ok=q<len(dd) and dd[q]==f[0].to_datetime64() and m[q,4]>0 and m[q,0]>0
        a.append(f[0] if len(f) else pd.NaT); b.append(m[q,0] if ok else np.nan); c.append(u.loc[f[0],'o'] if ok else np.nan)
    E['ltp0']=E.ltp; E['d']=a; E['ltp']=b; E['spot']=c; E=E[E.ltp.notna()&(E.d<E.exp)].copy(); E['d']=E.d-pd.Timedelta('1min'); return E
def one(g):
    x=pd.read_parquet(S+'/ce.pq'); P=Px(S); return g,simulate(nextopen(entries(x,g),P),P,rules=EX,last=last)
if __name__=='__main__':
    x=scored(S); x=x[(~x.idx)&(x.t=='CE')&(x.cush>=1.2)&(x.rom>=2)&x.dte.between(5,20)&(x.vol/x.lot>=50)]; x.to_parquet(S+'/ce.pq')
    with Pool(4) as p: L=p.map(one,G,chunksize=1)
    pd.to_pickle(L,S+'/search.pkl'); print('done',[len(t) for _,t in L])
