# shared: load replay scores, simulate trades from official daily prices, honest statistics
import numpy as np,pandas as pd,glob,os
COL='d sym exp k t slot dte lot spot ltp vol oil delta iv sf atm rk conv cush pop edge tail vs liq nb f_edge f_vrp f_dir f_cush f_surv f_ivr f_liq'.split()
IDX=['NIFTY','BANKNIFTY','SENSEX']
def scored(S):
    p=S+'/scored.pq'
    if os.path.exists(p): return pd.read_parquet(p)
    r=[pd.read_csv(f,names=COL,header=None) for f in sorted(glob.glob(S+'/scored/*.csv')) if os.path.getsize(f)>5]
    x=pd.concat(r,ignore_index=True); x['d']=pd.to_datetime(x.d); x['exp']=pd.to_datetime(x.exp); x['idx']=x.sym.isin(IDX); x['ptc']=x.ltp/x.spot*100
    x['rom']=x.ltp/(np.where(x.idx,.08,.15)*x.spot)*100
    # live bug: expiry-day ATM IV (500-875%) sits in every stock's IV history, so live IV rank is ~0. convD = as designed, conv = as it runs live
    W=[.24,.18,.15,.13,.1,.1,.1]; f=x[['f_edge','f_vrp','f_dir','f_cush','f_surv','f_ivr','f_liq']].fillna(0).values; has=x[['f_edge','f_vrp','f_dir','f_cush','f_surv','f_ivr','f_liq']].notna().values
    sc=(f*W).sum(1)/(has*W).sum(1); mult=np.where(sc>0,x.conv/100/sc,0); x['convD']=x.conv
    fix=(~x.idx)&x.f_ivr.notna(); x['conv']=np.where(fix,np.round((x.conv/100-mult*.1*(x.f_ivr.fillna(0)-np.minimum(x.f_ivr.fillna(0),.12)))*100),x.conv)
    # displayed list, as the screen builds it: stocks = top-24 per slot by conviction, 2 per name, liquid half; index = first 24 (puts first)
    x['disp']=False; ix=x.idx; x.loc[ix,'disp']=x.rk[ix]<24
    s=x[~ix&(x.rk<24)]; L=s[['d','slot','sym','liq']].drop_duplicates(['d','slot','sym']); L['lr']=L.groupby(['d','slot']).liq.rank(pct=True,method='max'); s=s.reset_index().merge(L[['d','slot','sym','lr']],on=['d','slot','sym'])
    s=s[s.lr>=.45].sort_values(['d','slot','conv'],ascending=[True,True,False],kind='stable'); s['n']=s.groupby(['d','slot','sym']).cumcount(); s=s[s.n<2]; s['p']=s.groupby(['d','slot']).cumcount(); x.loc[s['index'][s.p<24],'disp']=True
    x.to_parquet(p); return x
class Px:
    """official daily path of every contract + underlying in the entry day's share basis"""
    def __init__(z,S):
        z.px=pd.read_parquet(S+'/b_px.pq').drop_duplicates(['sym','d']); z.S=S; z.u={s:g.set_index('d') for s,g in z.px.groupby('sym')}
    def paths(z,E):
        o=pd.read_parquet(z.S+'/b_opt.pq',columns=['d','sym','exp','k','t','o','h','l','c','volS'],filters=[('sym','in',sorted(E.sym.unique()))]); o['k']=o.k.astype(float).round(2)
        key=E[['sym','exp','k','t']].drop_duplicates(); key['k']=key.k.astype(float).round(2); key['cid']=range(len(key)); o['exp']=o.exp.astype('datetime64[us]'); key['exp']=key.exp.astype('datetime64[us]')
        o=o.merge(key,on=['sym','exp','k','t']).sort_values(['cid','d']); return key,{c:(g.d.values,g[['o','h','l','c','volS']].values.astype(float)) for c,g in o.groupby('cid')}
RULES={'hold':(None,None),'take50':(.5,None),'take50_stop2':(.5,2.),'take50_stop3':(.5,3.),'stop2':(None,2.),'stop3':(None,3.),'take75':(.75,None),'take50c':('c',None)}
def simulate(E,P,slip=.025,rules=('take50','hold'),last=None):
    """E: entries (d,sym,exp,k,t,ltp,spot,...). P&L in % of entry contract value, before fees. Conservative: a day that touches
    both the stop and the target counts as the stop; stop fills at the worse of the open and the stop level, plus slippage."""
    E=E.reset_index(drop=True).copy(); E['k']=E.k.astype(float).round(2); E['exp']=E.exp.astype('datetime64[us]'); E['d']=E.d.astype('datetime64[us]'); key,pth=P.paths(E); cid=E.merge(key,on=['sym','exp','k','t'],how='left').cid.values
    res={r:[] for r in rules}; days={r:[] for r in rules}; how={r:[] for r in rules}; itm=[];mae=[];ca=[];gap=[]
    for i,(d,s,e,k,t,c0,sp) in enumerate(zip(E.d.values,E.sym,E.exp.values,E.k,E.t,E.ltp,E.spot)):
        u=P.u.get(s); j=u.loc[pd.Timestamp(d):pd.Timestamp(e)]; f0=j.cf.iloc[0]; done=(j.index[-1]==pd.Timestamp(e)) or (last is not None and pd.Timestamp(e)<=last)
        und=j.ac.values/f0; hh=j.ah.values/f0; ll=j.al.values/f0; oo=j.ao.values/f0
        sgn=1 if t=='CE' else -1; S1=und[-1]; intr=max(sgn*(S1-k),0); itm.append(bool(intr>0) if done else np.nan); ca.append(bool(abs(j.cf.iloc[-1]/f0-1)>1e-6))
        gap.append(np.nan if len(oo)<2 else np.max(sgn*(oo[1:]/und[:-1]-1))*100)
        dd,m=pth.get(cid[i],(np.array([]),np.zeros((0,5)))) if cid[i]==cid[i] else (np.array([]),np.zeros((0,5))); q=dd>d; dd=dd[q]; m=m[q]; tr=m[:,4]>0; cr=c0*(1-slip)
        mk=np.where(tr,m[:,1],m[:,3]); mae.append((mk.max()/c0) if len(mk) else np.nan)
        for r in rules:
            tk,st=RULES[r]; out=None
            for q in range(len(dd)):
                o_,h_,l_,c_,v_=m[q]
                if v_<=0: continue
                if st and h_>=st*c0: out=(cr-max(o_,st*c0)*(1+slip),'stop',dd[q]);break
                if tk=='c':
                    if c_<=.5*c0: out=(cr-.5*c0,'take',dd[q]);break
                elif tk and l_<=(1-tk)*c0: out=(cr-(1-tk)*c0,'take',dd[q]);break
            if out is None:
                if done: out=(cr-intr,'expiry',e)
                else: out=(np.nan,'open',e)
            res[r].append(out[0]/sp*100); how[r].append(out[1]); days[r].append(max(1,(pd.Timestamp(out[2])-pd.Timestamp(d)).days))
    for r in rules: E['p_'+r]=res[r]; E['h_'+r]=how[r]; E['n_'+r]=days[r]
    E['itm']=itm; E['mae']=mae; E['ca']=ca; E['gap']=gap; return E
def fees(E,r,N):
    """fees in % of contract value N (Rs): Rs20/order + GST, STT 0.15% of premium sold, exchange 0.0355% both ways + GST, stamp"""
    two=(E['h_'+r]!='expiry')|(E.itm==True); p=E.ltp/E.spot*100; b=np.where(two,np.maximum(p-E['p_'+r],0),0)
    return (20*(1+two)*1.18)/N*100+p*.0015+(p+b)*.000355*1.18+b*.00003
def boot(x,cl,n=4000,seed=1,w=None):
    """mean with 90% range, resampling whole clusters (expiry cycles)"""
    x=np.asarray(x,float); ok=~np.isnan(x); cl=np.asarray(cl)[ok]; x=x[ok]; g=pd.DataFrame(dict(x=x,c=cl)).groupby('c').x.agg(['sum','size']); r=np.random.default_rng(seed).integers(0,len(g),(n,len(g)))
    m=g['sum'].values[r].sum(1)/g['size'].values[r].sum(1); return x.mean(),*np.percentile(m,[5,95]),(m<=0).mean(),len(g)
