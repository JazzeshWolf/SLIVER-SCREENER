# attack the stock-call result: next-morning entry, next-close entry, matched controls, liquidity, slippage
import sys; sys.path.insert(0,__file__.rsplit('/',1)[0]); from lib import *; import b6_report as R
S=sys.argv[1]; x=scored(S); P=Px(S); last=pd.Timestamp('2026-12-21')
B=pd.read_parquet(S+'/r_best.pq'); B=B[[c for c in x.columns if c in B]]
def reprice(E,how):
    """same contracts, entered at the next session's open or close"""
    E=E.reset_index(drop=True).copy(); key,pth=P.paths(E); cid=E.assign(k=E.k.astype(float).round(2),exp=E.exp.astype('datetime64[us]')).merge(key,on=['sym','exp','k','t'],how='left').cid.values; keep=[]
    nd=[];np_=[];ns=[]
    for i,(d,s) in enumerate(zip(E.d.values,E.sym)):
        dd,m=pth.get(cid[i],(np.array([],dtype='datetime64[us]'),np.zeros((0,5)))); q=np.where(dd>d)[0]; u=P.u[s]; f=u.index[u.index>pd.Timestamp(d)]
        ok=len(q) and len(f) and dd[q[0]]==f[0].to_datetime64() and m[q[0],4]>0
        px=(m[q[0],0] if how=='open' else m[q[0],3]) if ok else 0; keep.append(ok and px>0)
        nd.append(f[0] if len(f) else pd.NaT); np_.append(px); ns.append((u.loc[f[0],'o' if how=='open' else 'c']) if ok else np.nan)
    E['d0']=E.d; E['d']=nd; E['ltp']=np_; E['ltp0']=B.ltp.values if len(B)==len(E) else np.nan; E['spot']=ns; return E[np.array(keep)&(E.d<E.exp)]
def show(T,lab,r='take50'):
    T=R.prep(T,r); O=[]
    for i,t in ((False,'CE'),(False,'PE'),(True,'CE'),(True,'PE')):
        q=T[(T.idx==i)&(T.t==t)&(T.d<'2026-08-01')]
        if len(q)>20: z=R.row(q,r); cm=q.groupby(q.exp.dt.strftime('%Y-%m')).m.mean(); O.append(dict(test=lab,exit=r,who=('index ' if i else 'stock ')+t,n=z['n'],mean=z['mean'],lo=z['lo'],hi=z['hi'],cyc_mean=cm.mean(),cyc_neg=(cm<0).mean()*100,itm=z['itm'],worst=z['worst'],keep=(q.net.sum()/(q.ltp/q.spot*100).sum())*100))
    print(pd.DataFrame(O).round(2).to_string(index=False,header=lab.startswith('A')),flush=True)
base=pd.read_parquet(S+'/r_best.pq')
for r in ('take50','hold'): show(base,'A same-day close',r)
T=reprice(B,'open'); print('next-open: kept',len(T),'of',len(B),'open/close price ratio median',(T.ltp/T.ltp0).median().round(3))
# entered at the open: that day's own high/low count, so shift the entry stamp one minute back
T['d']=T.d-pd.Timedelta('1min'); 
class Q(Px): pass
def sim_open(T,rules):
    U=T.copy(); return simulate(U,P,rules=rules,last=last)
# simulate() slices the underlying from the entry stamp, so give it the open-day row as day 0 for basis but let the option path include it
Z=sim_open(T,('take50','hold','take50_stop3')); Z.to_parquet(S+'/r_bestopen.pq')
for r in ('take50','hold','take50_stop3'): show(Z,'B next-day open',r)
Z=simulate(reprice(B,'close'),P,rules=('take50','hold'),last=last)
for r in ('take50','hold'): show(Z,'C next-day close',r)
